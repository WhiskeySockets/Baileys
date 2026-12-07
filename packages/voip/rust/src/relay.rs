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
    // Kept alive for as long as the channel may call them.
    _on_packet: Closure<dyn FnMut(JsValue)>,
    _on_close: Closure<dyn FnMut(JsValue)>,
}

impl Drop for JsRelayTransport {
    fn drop(&mut self) {
        let _ = js::call(&self.channel, "close", &[]);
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

        let packets = events_tx.clone();
        let on_packet = Closure::<dyn FnMut(JsValue)>::new(move |packet: JsValue| {
            let Some(bytes) = js::to_bytes(&packet) else {
                return;
            };
            if packets
                .try_send(RelayTransportEvent::PacketReceived(Bytes::from(bytes)))
                .is_err()
            {
                let _ = packets.try_send(RelayTransportEvent::InboundDropped(1));
            }
        });
        let closes = events_tx.clone();
        let on_close = Closure::<dyn FnMut(JsValue)>::new(move |reason: JsValue| {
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
        let _ = Reflect::set(&events, &"onPacket".into(), on_packet.as_ref());
        let _ = Reflect::set(&events, &"onClose".into(), on_close.as_ref());

        let pending = self
            .dial
            .call2(&JsValue::UNDEFINED, &endpoint, &events)
            .map_err(|error| relay_error(js::describe(&error)))?;
        let channel = js::await_value(pending).await.map_err(relay_error)?;
        events_tx
            .send(RelayTransportEvent::Connected)
            .await
            .map_err(|_| RelayTransportError::new(RelayTransportErrorKind::Closed))?;

        Ok((
            Arc::new(JsRelayTransport {
                channel,
                _on_packet: on_packet,
                _on_close: on_close,
            }),
            events_rx,
        ))
    }
}

#[async_trait(?Send)]
impl RelayTransport for JsRelayTransport {
    async fn send(&self, data: Bytes) -> RelayResult<()> {
        js::call(&self.channel, "send", &[js::bytes(&data)])
            .map(drop)
            .map_err(relay_error)
    }

    async fn disconnect(&self) {
        let _ = js::call(&self.channel, "close", &[]);
    }
}
