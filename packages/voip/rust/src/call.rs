//! `VoipCall`: one live call's media ports and every `CallHandle` control.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use futures::future::{AbortHandle, Abortable, Either, select};
use js_sys::{Function, Int16Array, Object, Promise, Uint8Array};
use wacore::voip_control::signaling::CallPhase;
use wacore::voip_control::{CallEvent, TimedVideoFrame};
use wasm_bindgen::JsCast;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;
use whatsapp_rust::voip::{
    CallEvents, CallHandle, CallTermination, KeyframeUrgency, VideoFecConfig, VideoUpgradeToken,
};

use crate::media::CallPorts;
use crate::wire::{self, error, parse_jid, set};

/// A live call. PCM is signed 16-bit, mono, 16 kHz, 960 samples (60 ms) per frame; in a group
/// call it is the engine's mix of every participant. Video is H.264 Annex-B access units.
#[wasm_bindgen]
pub struct VoipCall {
    handle: Rc<CallHandle>,
    ports: Rc<CallPorts>,
    events: Rc<RefCell<Option<CallEvents>>>,
    /// The peer's latest outstanding video upgrade request, for `acceptVideo()`.
    upgrade: Rc<Cell<Option<VideoUpgradeToken>>>,
}

impl VoipCall {
    pub fn new(handle: CallHandle, ports: CallPorts) -> Self {
        let events = handle.take_events();
        VoipCall {
            handle: Rc::new(handle),
            ports: Rc::new(ports),
            events: Rc::new(RefCell::new(events)),
            upgrade: Rc::new(Cell::new(None)),
        }
    }
}

/// Runs a `Result<(), CallError>` future as a JS promise resolving with `undefined`.
macro_rules! control {
    ($self:ident, |$handle:ident| $body:expr) => {{
        let $handle = $self.handle.clone();
        future_to_promise(async move {
            $body.await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }};
}

#[wasm_bindgen]
impl VoipCall {
    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.handle.call_id().to_string()
    }

    /// The other side's jid: the answering device of a 1:1 call, `<call-id>@call` for a group.
    #[wasm_bindgen(getter)]
    pub fn peer(&self) -> String {
        self.handle.peer_jid().to_string()
    }

    /// The jid the call was placed to or received from, before any device answered.
    #[wasm_bindgen(getter, js_name = initialPeer)]
    pub fn initial_peer(&self) -> String {
        self.handle.initial_peer_jid().to_string()
    }

    #[wasm_bindgen(getter)]
    pub fn creator(&self) -> String {
        self.handle.call_creator().to_string()
    }

    /// `calling`, `ringing`, `waiting`, `connecting`, `active` or `ended`.
    pub fn phase(&self) -> String {
        match self.handle.phase() {
            Some(CallPhase::Idle) | Some(CallPhase::Calling) => "calling",
            Some(CallPhase::Ringing) => "ringing",
            Some(CallPhase::WaitingRoom) => "waiting",
            Some(CallPhase::Connecting) => "connecting",
            Some(CallPhase::Active) => "active",
            Some(CallPhase::Ended) | None => "ended",
            Some(_) => "connecting",
        }
        .into()
    }

    /// True once a 1:1 call's media is up. Always false for a group call; use the roster.
    #[wasm_bindgen(js_name = mediaConnected)]
    pub fn media_connected(&self) -> bool {
        self.handle.media_connected()
    }

    /// Queue one microphone frame. Returns false when the queue is full or the call ended.
    #[wasm_bindgen(js_name = pushPcm)]
    pub fn push_pcm(&self, frame: &Int16Array) -> bool {
        self.ports.mic.try_send(frame.to_vec()).is_ok()
    }

    /// The next decoded frame, or `undefined` once the call ended.
    #[wasm_bindgen(js_name = pullPcm)]
    pub fn pull_pcm(&self) -> Promise {
        let speaker = self.ports.speaker.clone();
        future_to_promise(async move {
            match speaker.recv().await {
                Ok(frame) => Ok(Int16Array::from(frame.as_slice()).into()),
                Err(_) => Ok(JsValue::UNDEFINED),
            }
        })
    }

    /// Streams decoded PCM frames directly to `callback(Int16Array)` until the call ends or the
    /// returned unsubscribe function is called, avoiding a per-frame Promise allocation.
    #[wasm_bindgen(js_name = onPcm)]
    pub fn on_pcm(&self, callback: Function) -> Function {
        let speaker = self.ports.speaker.clone();
        let cancelled = Rc::new(Cell::new(false));
        let (abort_handle, abort_reg) = AbortHandle::new_pair();
        let flag = cancelled.clone();
        wasm_bindgen_futures::spawn_local(async move {
            let _ = Abortable::new(
                async move {
                    while !flag.get() {
                        let Ok(frame) = speaker.recv().await else {
                            break;
                        };
                        if flag.get() {
                            break;
                        }
                        let pcm = Int16Array::from(frame.as_slice());
                        // A throwing callback must not stop subsequent frames from arriving.
                        let _ = callback.call1(&JsValue::UNDEFINED, &pcm);
                    }
                },
                abort_reg,
            )
            .await;
        });
        let unsubscribe = Closure::<dyn FnMut()>::new(move || {
            if !cancelled.replace(true) {
                abort_handle.abort();
            }
        });
        unsubscribe.into_js_value().unchecked_into()
    }

    /// Queue one Annex-B access unit with its 90 kHz timestamp. Returns false when the queue is
    /// full or the call ended. Units pushed while video is off are dropped when it starts.
    #[wasm_bindgen(js_name = pushVideo)]
    pub fn push_video(&self, access_unit: Uint8Array, timestamp: u32) -> bool {
        let frame = TimedVideoFrame::builder()
            .data(access_unit.to_vec())
            .timestamp(timestamp)
            .build();
        self.ports.video_in.try_send(frame).is_ok()
    }

    /// The next received access unit as `{ data, keyframe, orientation, sender?, device?, pid?,
    /// timestamp, generation }`, or `undefined` once the call ended.
    #[wasm_bindgen(js_name = pullVideo)]
    pub fn pull_video(&self) -> Promise {
        let frames = self.ports.video_out.clone();
        let handle = self.handle.clone();
        future_to_promise(async move {
            let next = Box::pin(frames.recv());
            let ended = Box::pin(handle.wait_ended());
            Ok(match select(next, ended).await {
                Either::Left((Ok(frame), _)) => wire::video_frame(&frame),
                Either::Left((Err(_), _)) => JsValue::UNDEFINED,
                Either::Right(_) => match frames.try_recv() {
                    Ok(frame) => wire::video_frame(&frame),
                    Err(_) => JsValue::UNDEFINED,
                },
            })
        })
    }

    /// The next call event as `{ type, ... }`, or `undefined` once the stream ended.
    #[wasm_bindgen(js_name = nextEvent)]
    pub fn next_event(&self) -> Promise {
        let events = self.events.clone();
        let upgrade = self.upgrade.clone();
        future_to_promise(async move {
            let Some(mut stream) = events.borrow_mut().take() else {
                return Ok(JsValue::UNDEFINED);
            };
            let next = stream.recv().await;
            *events.borrow_mut() = Some(stream);
            Ok(match next {
                Ok(event) => {
                    if let CallEvent::PeerVideoStateChanged { upgrade_token, .. } = &event {
                        upgrade.set(*upgrade_token);
                    }
                    wire::event(&event)
                }
                Err(_) => JsValue::UNDEFINED,
            })
        })
    }

    #[wasm_bindgen(js_name = setMuted)]
    pub fn set_muted(&self, muted: bool) -> Promise {
        control!(self, |handle| handle.set_muted(muted))
    }

    #[wasm_bindgen(js_name = isMuted)]
    pub fn is_muted(&self) -> bool {
        self.handle.is_muted()
    }

    /// Ask the peer to upgrade this call to video, sending from the pushed access units.
    /// In a group call whose roster is video this just starts sending.
    #[wasm_bindgen(js_name = startVideo)]
    pub fn start_video(&self, fps: Option<f64>) -> Promise {
        if let Some(fps) = fps {
            self.ports.set_fps(fps);
        }
        let source = self.ports.video_source();
        let sink = self.ports.video_sink();
        control!(self, |handle| handle.start_video(source, sink))
    }

    /// Accept the peer's outstanding video upgrade request.
    #[wasm_bindgen(js_name = acceptVideo)]
    pub fn accept_video(&self, fps: Option<f64>) -> Promise {
        let Some(token) = self.upgrade.take() else {
            return Promise::reject(&error("no video upgrade request to accept"));
        };
        if let Some(fps) = fps {
            self.ports.set_fps(fps);
        }
        let source = self.ports.video_source();
        let sink = self.ports.video_sink();
        control!(self, |handle| handle.accept_video(token, source, sink))
    }

    /// Re-add our video direction in a call that is already video, after `stopVideo()`.
    #[wasm_bindgen(js_name = resumeVideo)]
    pub fn resume_video(&self, fps: Option<f64>) -> Promise {
        if let Some(fps) = fps {
            self.ports.set_fps(fps);
        }
        let source = self.ports.video_source();
        let sink = self.ports.video_sink();
        control!(self, |handle| handle.resume_video(source, sink))
    }

    /// Stop sending video. The peer's video keeps arriving.
    #[wasm_bindgen(js_name = stopVideo)]
    pub fn stop_video(&self) -> Promise {
        control!(self, |handle| handle.stop_video())
    }

    /// Re-send an upgrade request the peer has not answered yet.
    #[wasm_bindgen(js_name = reRequestVideoUpgrade)]
    pub fn re_request_video_upgrade(&self) -> Promise {
        control!(self, |handle| handle.re_request_video_upgrade())
    }

    /// Camera rotation in quarter turns clockwise (0..=3).
    #[wasm_bindgen(js_name = setVideoOrientation)]
    pub fn set_video_orientation(&self, orientation: u8) -> Promise {
        control!(self, |handle| handle.set_video_orientation(orientation))
    }

    /// Ask the peer (every video sender in a group) for a keyframe. Throttled by the engine.
    #[wasm_bindgen(js_name = requestPeerKeyframe)]
    pub fn request_peer_keyframe(&self, immediate: bool) {
        self.handle.request_peer_keyframe(if immediate {
            KeyframeUrgency::Immediate
        } else {
            KeyframeUrgency::Coalesced
        });
    }

    /// Turn forward error correction on our video on or off (1:1 calls only; on by default).
    #[wasm_bindgen(js_name = setVideoFec)]
    pub fn set_video_fec(&self, enabled: bool) {
        self.handle.set_video_fec(if enabled {
            VideoFecConfig::default()
        } else {
            VideoFecConfig::disabled()
        });
    }

    /// `{ local, peer }` video states, or `undefined` once the call ended.
    #[wasm_bindgen(js_name = videoStates)]
    pub fn video_states(&self) -> JsValue {
        let Some((local, peer)) = self.handle.video_states() else {
            return JsValue::UNDEFINED;
        };
        let out = Object::new();
        set(&out, "local", wire::video_state_name(local));
        set(&out, "peer", wire::video_state_name(peer));
        out.into()
    }

    /// The media engine's counters for this call, as a debug string. For diagnostics only: the
    /// format is not stable.
    #[wasm_bindgen(js_name = mediaStats)]
    pub fn media_stats(&self) -> String {
        format!("{:?}", self.handle.media_stats())
    }

    /// `{ snapshot, waitingRoom, raisedHands, screenShares }` for a group or call-link call,
    /// `undefined` for a 1:1 call.
    #[wasm_bindgen(js_name = groupState)]
    pub fn group_state(&self) -> JsValue {
        self.handle
            .group_state()
            .map(|state| wire::group_state(&state))
            .unwrap_or(JsValue::UNDEFINED)
    }

    /// Invite a user who is not in the roster yet.
    #[wasm_bindgen(js_name = inviteParticipant)]
    pub fn invite_participant(&self, jid: String) -> Promise {
        let target = parse_jid(&jid);
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.invite_participant(&target?).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Ring a roster member who is not connected.
    #[wasm_bindgen(js_name = ringParticipant)]
    pub fn ring_participant(&self, jid: String) -> Promise {
        let target = parse_jid(&jid);
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.ring_participant(&target?).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Wave/greet one user in an active voice chat.
    #[wasm_bindgen(js_name = waveParticipant, unchecked_return_type = "Promise<void>")]
    pub fn wave_participant(&self, jid: String) -> Promise {
        let target = parse_jid(&jid);
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.wave_participant(&target?).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Wave/greet the entire group in an active voice chat.
    #[wasm_bindgen(js_name = waveAll, unchecked_return_type = "Promise<void>")]
    pub fn wave_all(&self) -> Promise {
        control!(self, |handle| handle.wave_all())
    }

    #[wasm_bindgen(js_name = setHandRaised)]
    pub fn set_hand_raised(&self, raised: bool) -> Promise {
        control!(self, |handle| handle.set_hand_raised(raised))
    }

    /// Send an emoji reaction; an empty string removes ours.
    #[wasm_bindgen(js_name = sendReaction)]
    pub fn send_reaction(&self, emoji: String) -> Result<(), JsValue> {
        self.handle.send_reaction(emoji).map_err(error)
    }

    #[wasm_bindgen(js_name = startScreenShare)]
    pub fn start_screen_share(&self, screen_share_id: Option<u32>) -> Promise {
        control!(self, |handle| handle.start_screen_share(screen_share_id))
    }

    #[wasm_bindgen(js_name = stopScreenShare)]
    pub fn stop_screen_share(&self) -> Promise {
        control!(self, |handle| handle.stop_screen_share())
    }

    /// Require (or stop requiring) admin approval to join this call-link call.
    #[wasm_bindgen(js_name = setApprovalRequired)]
    pub fn set_approval_required(&self, enabled: bool) -> Promise {
        control!(self, |handle| handle.set_approval_required(enabled))
    }

    #[wasm_bindgen(js_name = admitWaitingUser)]
    pub fn admit_waiting_user(&self, jid: String) -> Promise {
        let user = parse_jid(&jid);
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.admit_waiting_user(&user?).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name = denyWaitingUser)]
    pub fn deny_waiting_user(&self, jid: String) -> Promise {
        let user = parse_jid(&jid);
        let handle = self.handle.clone();
        future_to_promise(async move {
            handle.deny_waiting_user(&user?).await.map_err(error)?;
            Ok(JsValue::UNDEFINED)
        })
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
        set(&out, "foreignFramesDecoded", stats.foreign_frames_decoded);
        set(
            &out,
            "audioFramesWithoutDecoder",
            stats.audio_frames_without_decoder,
        );
        set(&out, "srtpUnprotectFailed", stats.srtp_unprotect_failed);
        set(&out, "inboundDropped", stats.inbound_pipe_dropped);
        set(&out, "sinkDropped", stats.audio_sink_dropped);
        set(&out, "codecSwitches", stats.codec_switches);
        set(&out, "videoRtpReceived", stats.video_rtp_received);
        set(
            &out,
            "videoAccessUnitsCompleted",
            stats.video_access_units_completed,
        );
        set(&out, "videoSinkDropped", stats.video_sink_dropped);
        set(&out, "videoRtpLost", stats.video_rtp_lost);
        set(&out, "peerKeyframeRequests", stats.peer_keyframe_requests);
        out.into()
    }
}
