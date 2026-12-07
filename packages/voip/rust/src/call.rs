//! The JS-facing engine and call handle.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use js_sys::{Int16Array, Object, Promise, Reflect};
use wacore::types::call::{CallAction, IncomingCall};
use wacore::voip_control::{AudioSink, AudioSource, CallEvent, MediaCloseReason};
use wacore::voip_control::signaling::CallPhase;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;
use whatsapp_rust::voip::direct::{self, DirectCallHost};
use whatsapp_rust::voip::{CallEvents, CallHandle, CallTermination};

use crate::host::{JsHost, decode_node};

/// Frames of microphone PCM buffered ahead of the engine (60 ms each).
const MIC_CAPACITY: usize = 16;
/// Frames of decoded PCM buffered for the app before the oldest is dropped.
const SPEAKER_CAPACITY: usize = 32;

struct PcmSource(async_channel::Receiver<Vec<i16>>);
impl AudioSource for PcmSource {
    fn frames(&self) -> async_channel::Receiver<Vec<i16>> {
        self.0.clone()
    }
}

struct PcmSink(async_channel::Sender<Vec<i16>>);
impl AudioSink for PcmSink {
    fn playout(&self) -> async_channel::Sender<Vec<i16>> {
        self.0.clone()
    }
}

fn error(message: impl std::fmt::Display) -> JsValue {
    js_sys::Error::new(&message.to_string()).into()
}

fn set(target: &Object, key: &str, value: impl Into<JsValue>) {
    let _ = Reflect::set(target, &JsValue::from_str(key), &value.into());
}

fn parse_jid(jid: &str) -> Result<wacore_binary::Jid, JsValue> {
    jid.parse().map_err(|_| error(format!("invalid jid: {jid}")))
}

/// One Baileys socket's calls. Create it once per socket with the `VoipHost` for that socket.
#[wasm_bindgen]
pub struct VoipEngine {
    host: Arc<JsHost>,
    offers: Rc<RefCell<HashMap<String, IncomingCall>>>,
}

#[wasm_bindgen]
impl VoipEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(host: JsValue) -> VoipEngine {
        VoipEngine {
            host: JsHost::new(host),
            offers: Rc::new(RefCell::new(HashMap::new())),
        }
    }

    /// Feed one inbound `<call>` stanza (binary-encoded). Resolves with the parsed call as JSON, or
    /// `undefined` when the stanza was not for this engine (offline offer, stale, duplicate).
    /// Offers are retained so `accept(callId)` can answer them.
    pub fn ingest(&self, stanza: &[u8]) -> Promise {
        let host = self.host.clone();
        let offers = self.offers.clone();
        let node = decode_node(stanza);
        future_to_promise(async move {
            let node = node.map_err(error)?;
            let host: Arc<dyn DirectCallHost> = host;
            let Some(call) = direct::ingest(host, node.get()).await.map_err(error)? else {
                return Ok(JsValue::UNDEFINED);
            };
            let value = wire_call(&call);
            let call_id = call.action.call_id().to_string();
            match &call.action {
                CallAction::Offer { .. } => {
                    offers.borrow_mut().insert(call_id, call);
                }
                CallAction::Terminate { .. } | CallAction::Reject { .. } => {
                    offers.borrow_mut().remove(&call_id);
                }
                _ => {}
            }
            Ok(value)
        })
    }

    /// Place a 1:1 voice call to `peer` (a PN or LID user jid).
    pub fn call(&self, peer: String) -> Promise {
        let host = self.host.clone();
        future_to_promise(async move {
            let peer = parse_jid(&peer)?;
            let (source, sink, mic, speaker) = ports();
            let host: Arc<dyn DirectCallHost> = host;
            let handle = direct::call_pcm(host, &peer, source, sink).await.map_err(error)?;
            Ok(VoipCall::new(handle, mic, speaker).into())
        })
    }

    /// Answer a retained offer.
    pub fn accept(&self, call_id: String) -> Promise {
        let host = self.host.clone();
        let offer = self.offers.borrow_mut().remove(&call_id);
        future_to_promise(async move {
            let offer = offer.ok_or_else(|| error(format!("no pending offer {call_id}")))?;
            let (source, sink, mic, speaker) = ports();
            let host: Arc<dyn DirectCallHost> = host;
            let handle = direct::accept_pcm(host, &offer, source, sink).await.map_err(error)?;
            Ok(VoipCall::new(handle, mic, speaker).into())
        })
    }

    /// Forget a pending offer without answering it (the app rejected it through Baileys).
    pub fn forget(&self, call_id: &str) {
        self.offers.borrow_mut().remove(call_id);
    }

    /// The socket closed: end every call locally and send nothing.
    pub fn disconnect(&self) {
        self.offers.borrow_mut().clear();
        direct::disconnect(&*self.host);
    }
}

/// The parsed stanza for JS, with jids as strings.
fn wire_call(call: &IncomingCall) -> JsValue {
    let out = Object::new();
    set(&out, "from", call.from.to_string());
    set(&out, "stanza_id", call.stanza_id.clone());
    if let Some(notify) = &call.notify {
        set(&out, "notify", notify.clone());
    }
    set(&out, "offline", call.offline);
    let action = Object::new();
    set(&action, "type", call.action.wire_tag().to_string());
    set(&action, "call_id", call.action.call_id().to_string());
    set(&action, "call_creator", call.action.call_creator().to_string());
    match &call.action {
        CallAction::Offer {
            caller_pn,
            is_video,
            group_jid,
            ..
        } => {
            if let Some(pn) = caller_pn {
                set(&action, "caller_pn", pn.to_string());
            }
            set(&action, "is_video", *is_video);
            if let Some(group) = group_jid {
                set(&action, "group_jid", group.to_string());
            }
        }
        CallAction::Reject { reason, .. } | CallAction::Terminate { reason, .. } => {
            if let Some(reason) = reason {
                set(&action, "reason", reason.clone());
            }
        }
        _ => {}
    }
    set(&out, "action", action);
    out.into()
}

type Ports = (
    Arc<dyn AudioSource>,
    Arc<dyn AudioSink>,
    async_channel::Sender<Vec<i16>>,
    async_channel::Receiver<Vec<i16>>,
);

fn ports() -> Ports {
    let (mic_tx, mic_rx) = async_channel::bounded(MIC_CAPACITY);
    let (speaker_tx, speaker_rx) = async_channel::bounded(SPEAKER_CAPACITY);
    (
        Arc::new(PcmSource(mic_rx)),
        Arc::new(PcmSink(speaker_tx)),
        mic_tx,
        speaker_rx,
    )
}

/// A live call. PCM is signed 16-bit, mono, 16 kHz, 960 samples (60 ms) per frame.
#[wasm_bindgen]
pub struct VoipCall {
    handle: Rc<CallHandle>,
    mic: async_channel::Sender<Vec<i16>>,
    speaker: async_channel::Receiver<Vec<i16>>,
    events: Rc<RefCell<Option<CallEvents>>>,
}

impl VoipCall {
    fn new(
        handle: CallHandle,
        mic: async_channel::Sender<Vec<i16>>,
        speaker: async_channel::Receiver<Vec<i16>>,
    ) -> Self {
        let events = handle.take_events();
        VoipCall {
            handle: Rc::new(handle),
            mic,
            speaker,
            events: Rc::new(RefCell::new(events)),
        }
    }
}

#[wasm_bindgen]
impl VoipCall {
    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.handle.call_id().to_string()
    }

    #[wasm_bindgen(getter)]
    pub fn peer(&self) -> String {
        self.handle.peer_jid().to_string()
    }

    /// `calling`, `ringing`, `connecting`, `active` or `ended`.
    pub fn phase(&self) -> String {
        match self.handle.phase() {
            Some(CallPhase::Idle) | Some(CallPhase::Calling) => "calling",
            Some(CallPhase::Ringing) => "ringing",
            Some(CallPhase::WaitingRoom) | Some(CallPhase::Connecting) => "connecting",
            Some(CallPhase::Active) => "active",
            Some(CallPhase::Ended) | None => "ended",
            Some(_) => "connecting",
        }
        .into()
    }

    #[wasm_bindgen(js_name = mediaConnected)]
    pub fn media_connected(&self) -> bool {
        self.handle.media_connected()
    }

    /// Queue one microphone frame. Returns false when the queue is full or the call ended.
    #[wasm_bindgen(js_name = pushPcm)]
    pub fn push_pcm(&self, frame: Int16Array) -> bool {
        self.mic.try_send(frame.to_vec()).is_ok()
    }

    /// The next decoded frame, or `undefined` once the call ended.
    #[wasm_bindgen(js_name = pullPcm)]
    pub fn pull_pcm(&self) -> Promise {
        let speaker = self.speaker.clone();
        future_to_promise(async move {
            match speaker.recv().await {
                Ok(frame) => Ok(Int16Array::from(frame.as_slice()).into()),
                Err(_) => Ok(JsValue::UNDEFINED),
            }
        })
    }

    /// The next call event as `{ type, ... }`, or `undefined` once the stream ended.
    #[wasm_bindgen(js_name = nextEvent)]
    pub fn next_event(&self) -> Promise {
        let events = self.events.clone();
        future_to_promise(async move {
            let Some(mut stream) = events.borrow_mut().take() else {
                return Ok(JsValue::UNDEFINED);
            };
            let next = stream.recv().await;
            *events.borrow_mut() = Some(stream);
            Ok(match next {
                Ok(event) => event_to_js(&event),
                Err(_) => JsValue::UNDEFINED,
            })
        })
    }

    #[wasm_bindgen(js_name = setMuted)]
    pub fn set_muted(&self, muted: bool) -> Promise {
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.set_muted(muted).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name = isMuted)]
    pub fn is_muted(&self) -> bool {
        self.handle.is_muted()
    }

    /// Hang up. Resolves with `notified`, `partly`, `local` or `already-ended`.
    pub fn terminate(&self) -> Promise {
        let handle = self.handle.clone();
        future_to_promise(async move {
            Ok(match handle.terminate().await {
                CallTermination::PeerNotified => "notified",
                CallTermination::PartlyNotified { .. } => "partly",
                CallTermination::LocalOnly(_) => "local",
                CallTermination::AlreadyEnded => "already-ended",
                _ => "local",
            }
            .into())
        })
    }

    /// Resolves once the call ended for any reason.
    #[wasm_bindgen(js_name = waitEnded)]
    pub fn wait_ended(&self) -> Promise {
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.wait_ended().await;
            Ok(JsValue::UNDEFINED)
        })
    }

    pub fn stats(&self) -> JsValue {
        let stats = self.handle.media_stats();
        let out = Object::new();
        set(&out, "rtpReceived", stats.rtp_received);
        set(&out, "audioFramesDecoded", stats.audio_frames_decoded);
        set(&out, "audioFramesDelivered", stats.audio_frames_delivered);
        set(&out, "audioFramesConcealed", stats.audio_frames_concealed);
        set(&out, "srtpUnprotectFailed", stats.srtp_unprotect_failed);
        set(&out, "inboundDropped", stats.inbound_pipe_dropped);
        set(&out, "sinkDropped", stats.audio_sink_dropped);
        set(&out, "codecSwitches", stats.codec_switches);
        out.into()
    }
}

fn event_to_js(event: &CallEvent) -> JsValue {
    let out = Object::new();
    let kind = match event {
        CallEvent::RelayAllocated => "relayAllocated",
        CallEvent::MediaConnected => "mediaConnected",
        CallEvent::RelayAllocateFailed(code) => {
            set(&out, "code", *code);
            "relayAllocateFailed"
        }
        CallEvent::RelayAllocateTimedOut => "relayAllocateTimedOut",
        CallEvent::MediaSetupFailed(reason) => {
            set(&out, "reason", reason.clone());
            "mediaSetupFailed"
        }
        CallEvent::RelayReconnectTimedOut => "relayReconnectTimedOut",
        CallEvent::AudioReceptionStalled { silent_for_ms } => {
            set(&out, "silentForMs", format!("{silent_for_ms:?}"));
            "audioStalled"
        }
        CallEvent::Closed(reason) => {
            let (reason, detail) = match reason {
                MediaCloseReason::Local => ("local", None),
                MediaCloseReason::RelayDisconnected => ("relay_disconnected", None),
                MediaCloseReason::SendFailed(detail) => ("send_failed", Some(detail.clone())),
                MediaCloseReason::SetupFailed(detail) => ("setup_failed", Some(detail.clone())),
                #[allow(unreachable_patterns)]
                _ => ("unknown", None),
            };
            set(&out, "reason", reason);
            if let Some(detail) = detail {
                set(&out, "detail", detail);
            }
            "closed"
        }
        other => {
            set(&out, "debug", format!("{other:?}"));
            "other"
        }
    };
    set(&out, "type", kind);
    out.into()
}
