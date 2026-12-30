//! The relay transport, dialed by the JS host (`dialRelay`): node-datachannel in Node,
//! RTCPeerConnection in a browser. Packets are opaque here; STUN, SRTP and RTCP run in the engine.

use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use js_sys::{Function, Object, Reflect};
use wacore::voip_control::transport::{
    RelayDisconnectReason, RelayEndpointParams, RelayResult, RelayTransport, RelayTransportError,
    RelayTransportErrorKind, RelayTransportEvent, RelayTransportFactory,
};
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;

use crate::js;

/// Inbound packets queued before the engine reads them; beyond this they are dropped and counted.
const INBOUND_CAPACITY: usize = 512;

#[derive(Debug)]
struct DialError(String);

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DialError {}

fn relay_error(message: String) -> RelayTransportError {
    RelayTransportError::adapter(DialError(message))
}

pub struct JsRelayFactory {
    dial: Function,
    endpoint: RelayEndpointParams,
}

impl JsRelayFactory {
    pub fn new(dial: Function, endpoint: RelayEndpointParams) -> Self {
        Self { dial, endpoint }
    }
}

struct JsRelayTransport {
    channel: JsValue,
    send_fn: Function,
    buffered_amount_fn: Option<Function>,
    close_fn: Option<Function>,
    detached: std::rc::Rc<std::cell::Cell<bool>>,
    /// The dialer and parameters this channel was opened with, kept so a relay migration can
    /// redial without a new factory.
    dial: Function,
    endpoint: RelayEndpointParams,
}

impl Drop for JsRelayTransport {
    fn drop(&mut self) {
        self.detached.set(true);
        if let Some(close_fn) = &self.close_fn {
            let _ = close_fn.call0(&self.channel);
        }
    }
}

#[async_trait(?Send)]
impl RelayTransportFactory for JsRelayFactory {
    async fn connect(
        &self,
    ) -> RelayResult<(
        Arc<dyn RelayTransport>,
        async_channel::Receiver<RelayTransportEvent>,
    )> {
        let (events_tx, events_rx) = async_channel::bounded(INBOUND_CAPACITY);
        // The engine may drop this future (hangup during setup, 20 s dial ceiling). The JS dialer
        // keeps running, so its callbacks must outlive the future: they are leaked to JS and
        // become no-ops once the channel is detached, and a late channel is closed on arrival.
        let detached = std::rc::Rc::new(std::cell::Cell::new(false));
        struct DetachOnDrop(std::rc::Rc<std::cell::Cell<bool>>, bool);
        impl Drop for DetachOnDrop {
            fn drop(&mut self) {
                if !self.1 {
                    self.0.set(true);
                }
            }
        }
        let mut guard = DetachOnDrop(detached.clone(), false);
        // Set once `Connected` is queued. Until then the receiver is not handed to the engine, so
        // nothing drains the queue: packets a dialer delivers early must leave a slot for it.
        let connected = std::rc::Rc::new(std::cell::Cell::new(false));

        let packets = events_tx.clone();
        let packets_detached = detached.clone();
        let packets_connected = connected.clone();
        // Packets dropped on a full queue, reported once there is room. Reporting on the drop itself
        // would hit the same full queue and lose the count.
        let mut dropped: u32 = 0;
        let on_packet = Closure::<dyn FnMut(JsValue)>::new(move |packet: JsValue| {
            if packets_detached.get() {
                return;
            }
            let Some(bytes) = js::to_bytes(&packet) else {
                return;
            };
            let connected = packets_connected.get();
            // Sent before the packet, so a queue the engine drains one slot at a time still reports it.
            if dropped > 0
                && connected
                && packets
                    .try_send(RelayTransportEvent::InboundDropped(dropped))
                    .is_ok()
            {
                dropped = 0;
            }
            let room = connected || packets.len() + 1 < INBOUND_CAPACITY;
            if !room
                || packets
                    .try_send(RelayTransportEvent::PacketReceived(Bytes::from(bytes)))
                    .is_err()
            {
                dropped = dropped.saturating_add(1);
            }
        });
        let closes = events_tx.clone();
        let closes_detached = detached.clone();
        let on_close = Closure::<dyn FnMut(JsValue)>::new(move |reason: JsValue| {
            if closes_detached.get() {
                return;
            }
            let reason = match reason.as_string() {
                Some(reason) if !reason.is_empty() => RelayDisconnectReason::ReadError(reason),
                _ => RelayDisconnectReason::Closed,
            };
            // Unbounded intent: a close must not be lost to a full queue.
            let closes = closes.clone();
            wasm_bindgen_futures::spawn_local(async move {
                let _ = closes.send(RelayTransportEvent::Disconnected(reason)).await;
                closes.close();
            });
        });

        let endpoint = Object::new();
        let set = |key: &str, value: JsValue| {
            let _ = Reflect::set(&endpoint, &JsValue::from_str(key), &value);
        };
        set("ip", self.endpoint.addr.ip().to_string().into());
        set("port", JsValue::from(self.endpoint.addr.port()));
        set("iceUfrag", self.endpoint.ice_ufrag.clone().into());
        set("icePwd", self.endpoint.ice_pwd.clone().into());
        let events = Object::new();
        // Owned by JS from here on, so a late callback never hits a freed closure.
        let _ = Reflect::set(&events, &"onPacket".into(), &on_packet.into_js_value());
        let _ = Reflect::set(&events, &"onClose".into(), &on_close.into_js_value());

        let pending = self
            .dial
            .call2(&JsValue::UNDEFINED, &endpoint, &events)
            .map_err(|error| relay_error(js::describe(&error)))?;
        // If this future is dropped while dialing, a channel that opens later is closed at once.
        let late = detached.clone();
        let close_late = Closure::once(move |channel: JsValue| {
            if late.get() {
                let _ = js::call(&channel, "close", &[]);
            }
        });
        let pending = js_sys::Promise::resolve(&pending);
        // The rejection side is handled by the await below; this branch must not leave an
        // unhandled rejection of its own.
        let ignore = Closure::once(|_: JsValue| {});
        let _ = pending.then2(&close_late, &ignore);
        close_late.forget();
        ignore.forget();
        let channel = js::await_value(pending.into()).await.map_err(relay_error)?;
        events_tx
            .send(RelayTransportEvent::Connected)
            .await
            .map_err(|_| RelayTransportError::new(RelayTransportErrorKind::Closed))?;
        connected.set(true);

        let send_fn = js::method(&channel, "send").map_err(relay_error)?;
        let buffered_amount_fn = js::method(&channel, "bufferedAmount").ok();
        let close_fn = js::method(&channel, "close").ok();

        guard.1 = true;
        Ok((
            Arc::new(JsRelayTransport {
                channel,
                send_fn,
                buffered_amount_fn,
                close_fn,
                detached,
                dial: self.dial.clone(),
                endpoint: self.endpoint.clone(),
            }),
            events_rx,
        ))
    }
}

#[async_trait(?Send)]
impl RelayTransport for JsRelayTransport {
    async fn send(&self, data: Bytes) -> RelayResult<()> {
        self.send_fn
            .call1(&self.channel, &js::bytes(&data))
            .map(drop)
            .map_err(|error| relay_error(js::describe(&error)))
    }

    async fn disconnect(&self) {
        if let Some(close_fn) = &self.close_fn {
            let _ = close_fn.call0(&self.channel);
        }
    }

    /// The data channel's `bufferedAmount`, so the driver drops queued video whole once the link
    /// falls behind; 0 for a channel that does not report it.
    fn send_backlog(&self) -> usize {
        self.buffered_amount_fn
            .as_ref()
            .and_then(|f| f.call0(&self.channel).ok())
            .and_then(|value| value.as_f64())
            .filter(|bytes| bytes.is_finite() && *bytes > 0.0)
            .map_or(0, |bytes| bytes as usize)
    }

    /// Redials when the engine moves the call to another relay, which a group call does once its
    /// first participant connects. The seam carries only the address, so this reuses the ICE
    /// credentials the channel was opened with; the relay `<key>` they come from is per-call.
    /// The driver closes this channel once the replacement is up.
    async fn reconnect(
        &self,
        endpoint: std::net::SocketAddr,
    ) -> RelayResult<(
        Arc<dyn RelayTransport>,
        async_channel::Receiver<RelayTransportEvent>,
    )> {
        let factory = JsRelayFactory::new(
            self.dial.clone(),
            RelayEndpointParams {
                addr: endpoint,
                ..self.endpoint.clone()
            },
        );
        factory.connect().await
    }
}
