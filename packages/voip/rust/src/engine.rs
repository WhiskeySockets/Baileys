//! `VoipEngine`: one Baileys socket's calls. Ingress, placing, answering, declining and call links.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use js_sys::{Array, Promise};
use wacore::types::call::{CallAction, IncomingCall};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;
use whatsapp_rust::voip::direct::{self, DirectCallHost, DirectVideo};

use crate::call::VoipCall;
use crate::host::{JsHost, decode_node};
use crate::media::CallPorts;
use crate::wire::{self, error, parse_jid, parse_media};

type Offers = Rc<RefCell<HashMap<String, IncomingCall>>>;

/// One Baileys socket's calls. Create it once per socket with the `VoipHost` for that socket.
#[wasm_bindgen]
pub struct VoipEngine {
    host: Arc<JsHost>,
    offers: Offers,
}

/// Ports for a new call. `video` sends and receives video from the start; `fps` sets the cadence
/// of pushed access units (defaults to 15).
fn ports_for(video: bool, fps: Option<f64>) -> (CallPorts, Option<DirectVideo>) {
    let ports = CallPorts::new();
    if let Some(fps) = fps {
        ports.set_fps(fps);
    }
    let video = video.then(|| ports.direct_video());
    (ports, video)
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

    fn dyn_host(&self) -> Arc<dyn DirectCallHost> {
        self.host.clone()
    }

    fn offer(&self, call_id: &str) -> Result<IncomingCall, JsValue> {
        self.offers
            .borrow()
            .get(call_id)
            .cloned()
            .ok_or_else(|| error(format!("no pending offer {call_id}")))
    }

    /// Feed one inbound `<call>` stanza (binary-encoded). Resolves with
    /// `{ ack: 'host' | 'engine', notices, call?, controls }`. With `ack: 'engine'` the engine sent
    /// (or deliberately withheld) the ack and the host must not send its own. Offers and group
    /// invitations are retained so `accept(callId)` can answer them.
    pub fn ingest(&self, stanza: &[u8]) -> Promise {
        let host = self.dyn_host();
        let offers = self.offers.clone();
        let node = decode_node(stanza);
        future_to_promise(async move {
            let node = node.map_err(error)?;
            let ingested = direct::ingest_call(host, node.get()).await.map_err(error)?;
            let value = wire::ingested(&ingested);
            let mut offers = offers.borrow_mut();
            for notice in &ingested.notices {
                if let Some(call_id) = wire::notice_call_id(notice) {
                    offers.remove(call_id);
                }
            }
            if let Some(call) = &ingested.call {
                let call_id = call.action.call_id().to_string();
                match &call.action {
                    CallAction::Offer { .. }
                        if !call.offline && !call.is_voice_chat_announcement() =>
                    {
                        offers.insert(call_id, call.clone());
                    }
                    CallAction::Terminate { .. } | CallAction::Reject { .. } => {
                        offers.remove(&call_id);
                    }
                    _ => {}
                }
            }
            Ok(value)
        })
    }

    /// Place a 1:1 call to `peer` (a PN or LID user jid); `video` makes it a video call.
    pub fn call(&self, peer: String, video: bool, fps: Option<f64>) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let peer = parse_jid(&peer)?;
            let (mut ports, video) = ports_for(video, fps);
            let handle = direct::call(host, &peer, ports.take_audio(), video)
                .await
                .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Answer a retained offer: a 1:1 call or a group invitation. `video` answers a video offer
    /// with video; it fails on an audio-only offer.
    pub fn accept(&self, call_id: String, video: bool, fps: Option<f64>) -> Promise {
        let host = self.dyn_host();
        let offers = self.offers.clone();
        let offer = self.offer(&call_id);
        future_to_promise(async move {
            let offer = offer?;
            let (mut ports, video) = ports_for(video, fps);
            let result = direct::accept(host, &offer, ports.take_audio(), video, false).await;
            // A replacement may have arrived while the previous answer was in flight.
            let mut pending = offers.borrow_mut();
            if pending.get(&call_id).is_some_and(|current| {
                current.ringing_generation() == offer.ringing_generation()
                    && current.stanza_id == offer.stanza_id
            }) && (result.is_ok() || offer.is_lightweight)
            {
                pending.remove(&call_id);
            }
            Ok(VoipCall::new(result.map_err(error)?, ports).into())
        })
    }

    /// Ring `targets` (user jids) in an ad-hoc group call, or with `group` a call bound to that
    /// WhatsApp group that rings `targets` only.
    #[wasm_bindgen(js_name = groupCall)]
    pub fn group_call(
        &self,
        targets: Array,
        group: Option<String>,
        video: bool,
        fps: Option<f64>,
    ) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let targets = targets
                .iter()
                .map(|target| {
                    target
                        .as_string()
                        .ok_or_else(|| error("group call targets must be jid strings"))
                        .and_then(|target| parse_jid(&target))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let group = group.as_deref().map(parse_jid).transpose()?;
            let (mut ports, video) = ports_for(video, fps);
            let handle = direct::group_call(host, &targets, group, ports.take_audio(), video)
                .await
                .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Ring every current member of the WhatsApp group `group`.
    #[wasm_bindgen(js_name = groupCallById)]
    pub fn group_call_by_id(&self, group: String, video: bool, fps: Option<f64>) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let group = parse_jid(&group)?;
            let (mut ports, video) = ports_for(video, fps);
            let handle = direct::group_call_by_id(host, &group, ports.take_audio(), video)
                .await
                .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Start a lightweight, audio-only voice chat in `group`. When `targets` is omitted, uses
    /// the group membership hash instead of an explicit device list.
    #[wasm_bindgen(js_name = voiceChat, unchecked_return_type = "Promise<VoipCall>")]
    pub fn voice_chat(
        &self,
        group: String,
        #[wasm_bindgen(unchecked_optional_param_type = "string[]")] targets: Option<Array>,
    ) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let group = parse_jid(&group)?;
            let targets = targets
                .map(|arr| {
                    arr.iter()
                        .map(|target| {
                            target
                                .as_string()
                                .ok_or_else(|| error("voice chat targets must be jid strings"))
                                .and_then(|target| parse_jid(&target))
                        })
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?;
            let (mut ports, _) = ports_for(false, None);
            let handle = direct::voice_chat(host, &group, targets.as_deref(), ports.take_audio())
                .await
                .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Query an ongoing group call / voice chat lobby (`<lobby query="1"/>`) without joining it.
    #[wasm_bindgen(js_name = queryLobby, unchecked_return_type = "Promise<import('baileys-voip').GroupCallRoster | null>")]
    pub fn query_lobby(&self, call_id: String, creator: String) -> Promise {
        let host = self.host.clone();
        future_to_promise(async move {
            let creator = parse_jid(&creator)?;
            let snapshot = direct::query_lobby(&*host, &call_id, &creator)
                .await
                .map_err(error)?;
            Ok(snapshot
                .as_ref()
                .map(wire::group_update)
                .unwrap_or(JsValue::NULL))
        })
    }

    /// Join an ongoing voice chat directly via `<lobby/>` + active-group `<accept>`, without
    /// waiting for a manual ring/invite offer.
    #[wasm_bindgen(js_name = joinVoiceChat, unchecked_return_type = "Promise<VoipCall>")]
    pub fn join_voice_chat(
        &self,
        call_id: String,
        creator: String,
        group: Option<String>,
    ) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let creator = parse_jid(&creator)?;
            let (mut ports, _) = ports_for(false, None);
            let group = group.as_deref().map(parse_jid).transpose()?;
            let handle = direct::join_voice_chat(
                host,
                &call_id,
                &creator,
                group.as_ref(),
                ports.take_audio(),
            )
            .await
            .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Join a call link (token or `https://call.whatsapp.com/<media>/<token>`) of `media`
    /// (`audio` or `video`). Resolves once the join request is accepted, possibly into the waiting
    /// room; media attaches once admitted.
    #[wasm_bindgen(js_name = callLink)]
    pub fn call_link(&self, link: String, media: String, video: bool, fps: Option<f64>) -> Promise {
        let host = self.dyn_host();
        future_to_promise(async move {
            let media = parse_media(&media)?;
            let (mut ports, video) = ports_for(video, fps);
            let handle = direct::call_link(host, &link, media, ports.take_audio(), video)
                .await
                .map_err(error)?;
            Ok(VoipCall::new(handle, ports).into())
        })
    }

    /// Create a reusable call link. Resolves with `{ token, media, url }`.
    #[wasm_bindgen(js_name = createCallLink)]
    pub fn create_call_link(&self, media: String) -> Promise {
        let host = self.host.clone();
        future_to_promise(async move {
            let media = parse_media(&media)?;
            let link = direct::create_call_link(&*host, media)
                .await
                .map_err(error)?;
            Ok(wire::call_link(&link))
        })
    }

    /// Look a call link up without joining it.
    #[wasm_bindgen(js_name = previewCallLink)]
    pub fn preview_call_link(&self, link: String, media: String) -> Promise {
        let host = self.host.clone();
        future_to_promise(async move {
            let media = parse_media(&media)?;
            let preview = direct::preview_call_link(&*host, &link, media)
                .await
                .map_err(error)?;
            Ok(wire::call_link_preview(&preview))
        })
    }

    /// Decline a retained offer on every device (1:1 or group).
    pub fn reject(&self, call_id: String) -> Promise {
        let host = self.host.clone();
        let offers = self.offers.clone();
        let offer = self.offer(&call_id);
        future_to_promise(async move {
            let offer = offer?;
            offers.borrow_mut().remove(&call_id);
            direct::reject(&*host, &offer).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Decline by signaling identifiers alone, for an offer this engine did not retain.
    #[wasm_bindgen(js_name = rejectCall)]
    pub fn reject_call(&self, call_id: String, peer: String, creator: String) -> Promise {
        let host = self.host.clone();
        self.offers.borrow_mut().remove(&call_id);
        future_to_promise(async move {
            let peer = parse_jid(&peer)?;
            let creator = parse_jid(&creator)?;
            direct::reject_call(&*host, &call_id, &peer, &creator)
                .await
                .map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Send the early `<preaccept>` for a retained group invitation.
    #[wasm_bindgen(js_name = preacceptGroupInvite)]
    pub fn preaccept_group_invite(&self, call_id: String) -> Promise {
        let host = self.host.clone();
        let offer = self.offer(&call_id);
        future_to_promise(async move {
            direct::preaccept_group_invite(&*host, &offer?)
                .await
                .map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Send the early call-scoped `<accept>` for a retained group invitation; `accept(callId)`
    /// attaches media afterwards.
    #[wasm_bindgen(js_name = acceptGroupInvite)]
    pub fn accept_group_invite(&self, call_id: String) -> Promise {
        let host = self.host.clone();
        let offer = self.offer(&call_id);
        future_to_promise(async move {
            direct::accept_group_invite(&*host, &offer?)
                .await
                .map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Forget a pending offer without answering it.
    pub fn forget(&self, call_id: &str) {
        self.offers.borrow_mut().remove(call_id);
    }

    /// The socket closed: end every call locally and send nothing.
    pub fn disconnect(&self) {
        self.offers.borrow_mut().clear();
        direct::disconnect(&*self.host);
    }
}
