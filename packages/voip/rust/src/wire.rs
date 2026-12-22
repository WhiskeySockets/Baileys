//! Engine types as plain JS objects. Jids always cross as strings; no `Jid` is ever serialized
//! through serde, whose shape for it is a struct.

use js_sys::{Array, Object, Reflect, Uint8Array};
use wacore::types::call::{
    CallAction, CallEndedElsewhere, ElsewhereOutcome, IncomingCall, MissedCall, MissedReason,
    VideoState,
};
use wacore::types::group_call::{
    CallLink, CallLinkMedia, CallLinkPreview, GroupCallParticipant, GroupCallUpdate, ScreenShare,
    ScreenShareState, WaitingRoom,
};
use wacore::voip_control::group::GroupCallState;
use wacore::voip_control::{
    CallEvent, MediaAudioCodec, MediaCloseReason, MediaCodecDecisionSource, MediaGroupControlKind,
    MediaSilenceReason, VideoFrame,
};
use wacore_binary::Jid;
use wasm_bindgen::JsValue;
use whatsapp_rust::voip::direct::{AckOwnership, CallNotice, Ingested};

pub fn error(message: impl std::fmt::Display) -> JsValue {
    js_sys::Error::new(&message.to_string()).into()
}

pub fn set(target: &Object, key: &str, value: impl Into<JsValue>) {
    let _ = Reflect::set(target, &JsValue::from_str(key), &value.into());
}

fn set_opt<T: Into<JsValue>>(target: &Object, key: &str, value: Option<T>) {
    if let Some(value) = value {
        set(target, key, value);
    }
}

fn jid(jid: &Jid) -> JsValue {
    JsValue::from(jid.to_string())
}

pub fn parse_jid(text: &str) -> Result<Jid, JsValue> {
    text.parse()
        .map_err(|_| error(format!("invalid jid: {text}")))
}

pub fn parse_media(media: &str) -> Result<CallLinkMedia, JsValue> {
    match media {
        "audio" => Ok(CallLinkMedia::Audio),
        "video" => Ok(CallLinkMedia::Video),
        other => Err(error(format!(
            "call link media must be audio or video, got {other}"
        ))),
    }
}

pub fn media_name(media: CallLinkMedia) -> &'static str {
    match media {
        CallLinkMedia::Audio => "audio",
        CallLinkMedia::Video => "video",
    }
}

pub fn video_state_name(state: VideoState) -> &'static str {
    match state {
        VideoState::Disabled => "disabled",
        VideoState::Enabled => "enabled",
        VideoState::Paused => "paused",
        VideoState::UpgradeRequest | VideoState::UpgradeRequestV2 => "upgradeRequest",
        VideoState::UpgradeAccept => "upgradeAccept",
        VideoState::UpgradeReject => "upgradeReject",
        VideoState::Stopped => "stopped",
        VideoState::UpgradeRejectByTimeout => "upgradeRejectByTimeout",
        VideoState::UpgradeCancel => "upgradeCancel",
        VideoState::UpgradeCancelByTimeout => "upgradeCancelByTimeout",
        VideoState::UnknownPeer => "unknownPeer",
        VideoState::Error => "error",
        _ => "unknown",
    }
}

fn screen_share_state(state: ScreenShareState) -> &'static str {
    match state {
        ScreenShareState::Started => "started",
        ScreenShareState::Stopped => "stopped",
    }
}

fn codec_name(codec: MediaAudioCodec) -> &'static str {
    match codec {
        MediaAudioCodec::Mlow => "mlow",
        MediaAudioCodec::Opus => "opus",
        #[allow(unreachable_patterns)]
        _ => "unknown",
    }
}

fn decision_source(source: MediaCodecDecisionSource) -> &'static str {
    match source {
        MediaCodecDecisionSource::Negotiated => "negotiated",
        MediaCodecDecisionSource::Content => "content",
        #[allow(unreachable_patterns)]
        _ => "unknown",
    }
}

fn silence_reason(reason: MediaSilenceReason) -> &'static str {
    match reason {
        MediaSilenceReason::NoDecoderForNegotiatedCodec => "noDecoderForNegotiatedCodec",
        MediaSilenceReason::AuthenticationFailing => "authenticationFailing",
        MediaSilenceReason::UnexpectedPayloadType => "unexpectedPayloadType",
        MediaSilenceReason::CodecRejectingFrames => "codecRejectingFrames",
        MediaSilenceReason::CodecFlapping => "codecFlapping",
        _ => "unknown",
    }
}

pub fn call_link(link: &CallLink) -> JsValue {
    let out = Object::new();
    set(&out, "token", link.token.clone());
    set(&out, "media", media_name(link.media));
    set(&out, "url", link.url());
    out.into()
}

pub fn call_link_preview(preview: &CallLinkPreview) -> JsValue {
    let out = Object::new();
    set(&out, "token", preview.token.clone());
    set(&out, "media", media_name(preview.media));
    set(&out, "creator", jid(&preview.creator));
    set_opt(&out, "creatorPn", preview.creator_pn.as_ref().map(jid));
    set(&out, "waitingRoomEnabled", preview.waiting_room_enabled);
    set(&out, "isAdmin", preview.is_admin);
    out.into()
}

fn participant(participant: &GroupCallParticipant) -> JsValue {
    let out = Object::new();
    set(&out, "jid", jid(&participant.jid));
    set_opt(&out, "state", participant.state.clone());
    set_opt(&out, "type", participant.participant_type.clone());
    set_opt(&out, "error", participant.error);
    let devices: Array = participant
        .devices
        .iter()
        .map(|device| {
            let entry = Object::new();
            set(&entry, "jid", jid(&device.jid));
            set_opt(&entry, "platform", device.platform.clone());
            set_opt(&entry, "pid", device.pid);
            JsValue::from(entry)
        })
        .collect();
    set(&out, "devices", devices);
    out.into()
}

pub fn group_update(update: &GroupCallUpdate) -> JsValue {
    let out = Object::new();
    set(&out, "callId", update.call_id.clone());
    set(&out, "callCreator", jid(&update.call_creator));
    set_opt(&out, "groupJid", update.group_jid.as_ref().map(jid));
    set(&out, "transactionId", update.transaction_id);
    set(&out, "media", update.media.clone());
    set(&out, "connectedLimit", update.connected_limit);
    set(&out, "joinable", update.joinable);
    set(&out, "avUpgradable", update.av_upgradable);
    let participants: Array = update.participants.iter().map(participant).collect();
    set(&out, "participants", participants);
    out.into()
}

pub fn waiting_room(room: &WaitingRoom) -> JsValue {
    let out = Object::new();
    set(&out, "callId", room.call_id.clone());
    set(&out, "callCreator", jid(&room.call_creator));
    set(&out, "linkToken", room.link_token.clone());
    set(&out, "media", media_name(room.media));
    set(&out, "enabled", room.enabled);
    set(&out, "isAdmin", room.is_admin);
    set_opt(&out, "transactionId", room.transaction_id);
    let users: Array = room
        .users
        .iter()
        .map(|user| {
            let entry = Object::new();
            set(&entry, "jid", jid(&user.jid));
            set_opt(&entry, "pn", user.pn.as_ref().map(jid));
            set(&entry, "state", user.state.clone());
            JsValue::from(entry)
        })
        .collect();
    set(&out, "users", users);
    out.into()
}

fn screen_share(target: &Object, share: &ScreenShare) {
    set(target, "state", screen_share_state(share.state));
    set_opt(target, "screenShareId", share.screen_share_id);
}

pub fn group_state(state: &GroupCallState) -> JsValue {
    let out = Object::new();
    match state.snapshot() {
        Some(update) => set(&out, "snapshot", group_update(update)),
        None => set(&out, "snapshot", JsValue::NULL),
    }
    match state.waiting_room() {
        Some(room) => set(&out, "waitingRoom", waiting_room(room)),
        None => set(&out, "waitingRoom", JsValue::NULL),
    }
    let mut hands: Vec<String> = state
        .raised_hands()
        .iter()
        .map(ToString::to_string)
        .collect();
    hands.sort();
    set(
        &out,
        "raisedHands",
        hands.into_iter().map(JsValue::from).collect::<Array>(),
    );
    let mut shares: Vec<(String, &ScreenShare)> = state
        .screen_shares()
        .iter()
        .map(|(participant, share)| (participant.to_string(), share))
        .collect();
    shares.sort_by(|a, b| a.0.cmp(&b.0));
    let shares: Array = shares
        .into_iter()
        .map(|(participant, share)| {
            let entry = Object::new();
            set(&entry, "participant", participant);
            screen_share(&entry, share);
            JsValue::from(entry)
        })
        .collect();
    set(&out, "screenShares", shares);
    out.into()
}

/// The parsed stanza for JS, with jids as strings. Action fields keep the wire's snake_case.
pub fn incoming_call(call: &IncomingCall) -> JsValue {
    let out = Object::new();
    set(&out, "from", jid(&call.from));
    set(&out, "stanza_id", call.stanza_id.clone());
    set_opt(&out, "notify", call.notify.clone());
    set(&out, "offline", call.offline);
    set_opt(
        &out,
        "timestamp",
        call.timestamp.map(|time| time.as_secs() as f64),
    );
    set_opt(&out, "video_orientation", call.video_orientation);
    if let Some(group) = &call.group {
        set(&out, "group", group_update(group));
    }
    let action = Object::new();
    set(&action, "type", call.action.wire_tag().to_string());
    set(&action, "call_id", call.action.call_id().to_string());
    set(&action, "call_creator", jid(call.action.call_creator()));
    match &call.action {
        CallAction::Offer {
            caller_pn,
            is_video,
            group_jid,
            joinable,
            ..
        } => {
            set_opt(&action, "caller_pn", caller_pn.as_ref().map(jid));
            set(&action, "is_video", *is_video);
            set(&action, "joinable", *joinable);
            set(&action, "is_lightweight", call.is_lightweight);
            set(&action, "announcement", call.is_voice_chat_announcement());
            set_opt(&action, "silence_reason", call.silence_reason.clone());
            set_opt(&action, "group_jid", group_jid.as_ref().map(jid));
        }
        CallAction::OfferNotice {
            is_video, is_group, ..
        } => {
            set(&action, "is_video", *is_video);
            set(&action, "is_group", *is_group);
        }
        CallAction::Reject { reason, .. } | CallAction::Terminate { reason, .. } => {
            set_opt(&action, "reason", reason.clone());
        }
        CallAction::VideoState {
            state, orientation, ..
        } => {
            set(&action, "state", video_state_name(*state));
            set_opt(&action, "orientation", *orientation);
        }
        CallAction::GroupUpdate { update } => set(&action, "update", group_update(update)),
        CallAction::WaitingRoomUpdate { room } => set(&action, "room", waiting_room(room)),
        CallAction::RaiseHand { raised, .. } => set(&action, "raised", *raised),
        CallAction::ScreenShare {
            screen_share: share,
            ..
        } => screen_share(&action, share),
        _ => {}
    }
    set(&out, "action", action);
    out.into()
}

fn missed(call: &MissedCall) -> JsValue {
    let out = Object::new();
    set(&out, "type", "missed");
    set(&out, "from", jid(&call.from));
    set(&out, "call_id", call.call_id.clone());
    set(&out, "timestamp", call.timestamp.as_secs() as f64);
    let reason = match call.reason {
        MissedReason::Offline => "offline",
        MissedReason::Remote => "remote",
        _ => "unknown",
    };
    set(&out, "reason", reason);
    out.into()
}

fn ended_elsewhere(call: &CallEndedElsewhere) -> JsValue {
    let out = Object::new();
    set(&out, "type", "ended_elsewhere");
    set(&out, "from", jid(&call.from));
    set(&out, "call_id", call.call_id.clone());
    set(&out, "timestamp", call.timestamp.as_secs() as f64);
    let outcome = match call.outcome {
        ElsewhereOutcome::Accepted => "accepted",
        ElsewhereOutcome::Rejected => "rejected",
        _ => "unknown",
    };
    set(&out, "outcome", outcome);
    out.into()
}

/// Call ids a notice settles, so a retained offer can be dropped.
pub fn notice_call_id(notice: &CallNotice) -> Option<&str> {
    match notice {
        CallNotice::Missed(call) => Some(&call.call_id),
        CallNotice::EndedElsewhere(call) => Some(&call.call_id),
        _ => None,
    }
}

/// `{ ack, notices, call?, controls }`, surfaced in that order by the manager.
pub fn ingested(ingested: &Ingested) -> JsValue {
    let out = Object::new();
    let ack = match ingested.ack {
        AckOwnership::Engine => "engine",
        _ => "host",
    };
    set(&out, "ack", ack);
    let notices: Array = ingested
        .notices
        .iter()
        .filter_map(|notice| match notice {
            CallNotice::Missed(call) => Some(missed(call)),
            CallNotice::EndedElsewhere(call) => Some(ended_elsewhere(call)),
            _ => None,
        })
        .collect();
    set(&out, "notices", notices);
    if let Some(call) = &ingested.call {
        set(&out, "call", incoming_call(call));
    }
    let controls: Array = ingested.controls.iter().map(incoming_call).collect();
    set(&out, "controls", controls);
    out.into()
}

pub fn video_frame(frame: &VideoFrame) -> JsValue {
    let out = Object::new();
    set(&out, "data", Uint8Array::from(frame.data.as_slice()));
    set(&out, "keyframe", frame.keyframe);
    set(&out, "orientation", frame.orientation);
    set_opt(&out, "sender", frame.sender.as_ref().map(jid));
    set_opt(&out, "device", frame.device.as_ref().map(jid));
    set_opt(&out, "pid", frame.pid);
    set(&out, "timestamp", frame.timestamp);
    set(&out, "generation", frame.generation as f64);
    out.into()
}

pub fn event(event: &CallEvent) -> JsValue {
    let out = Object::new();
    let kind = match event {
        CallEvent::RelayAllocated => "relayAllocated",
        CallEvent::MediaConnected => "mediaConnected",
        CallEvent::ForeignAudio(bytes) => {
            set(&out, "bytes", bytes.len() as u32);
            "foreignAudio"
        }
        CallEvent::ForeignGroupAudio(frame) => {
            set(&out, "bytes", frame.data.len() as u32);
            set_opt(&out, "sender", frame.sender.as_ref().map(jid));
            set_opt(&out, "device", frame.device.as_ref().map(jid));
            "foreignGroupAudio"
        }
        CallEvent::AudioFormatMismatch {
            expected_rate,
            received_rates,
        } => {
            set(&out, "expectedRate", *expected_rate);
            let rates: Array = received_rates
                .iter()
                .map(|rate| JsValue::from(*rate))
                .collect();
            set(&out, "receivedRates", rates);
            "audioFormatMismatch"
        }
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
        CallEvent::PeerVideoStateChanged {
            source,
            call_creator,
            state,
            orientation,
            upgrade_token,
        } => {
            set(&out, "source", jid(source));
            set(&out, "callCreator", jid(call_creator));
            set(&out, "state", video_state_name(*state));
            set_opt(&out, "orientation", *orientation);
            set(&out, "upgradeRequest", upgrade_token.is_some());
            "peerVideoStateChanged"
        }
        CallEvent::VideoKeyframeNeeded => "videoKeyframeNeeded",
        CallEvent::GroupUpdated(update) => {
            set(&out, "update", group_update(update));
            "groupUpdated"
        }
        CallEvent::WaitingRoomUpdated(room) => {
            set(&out, "room", waiting_room(room));
            "waitingRoomUpdated"
        }
        CallEvent::WaitingRoomHeartbeatFailed => "waitingRoomHeartbeatFailed",
        CallEvent::GroupControlRejected { control } => {
            let control = match control {
                MediaGroupControlKind::Update => "update",
                MediaGroupControlKind::Epoch => "epoch",
                MediaGroupControlKind::Reaction => "reaction",
                #[allow(unreachable_patterns)]
                _ => "unknown",
            };
            set(&out, "control", control);
            "groupControlRejected"
        }
        CallEvent::GroupRekeyFailed => "groupRekeyFailed",
        CallEvent::HandRaised {
            participant,
            raised,
        } => {
            set(&out, "participant", jid(participant));
            set(&out, "raised", *raised);
            "handRaised"
        }
        CallEvent::ScreenShareChanged {
            participant,
            screen_share: share,
        } => {
            set(&out, "participant", jid(participant));
            screen_share(&out, share);
            "screenShareChanged"
        }
        CallEvent::Reaction {
            participant,
            device,
            pid,
            emoji,
            removed,
        } => {
            set(&out, "participant", jid(participant));
            set(&out, "device", jid(device));
            set_opt(&out, "pid", *pid);
            set_opt(&out, "emoji", emoji.clone());
            set(&out, "removed", *removed);
            "reaction"
        }
        CallEvent::RtcpReceived {
            packet_types,
            sender_ssrc,
            ..
        } => {
            set(&out, "senderSsrc", *sender_ssrc);
            let types: Array = packet_types
                .iter()
                .map(|kind| JsValue::from(*kind))
                .collect();
            set(&out, "packetTypes", types);
            "rtcp"
        }
        CallEvent::OutboundMediaDropped {
            video_access_units,
            packets,
        } => {
            set(&out, "videoAccessUnits", *video_access_units);
            set(&out, "packets", *packets);
            "outboundMediaDropped"
        }
        CallEvent::AudioSilent {
            silent_for_ms,
            rtp_received,
            frames_produced,
            dominant_reason,
        } => {
            set(&out, "silentForMs", *silent_for_ms as f64);
            set(&out, "rtpReceived", *rtp_received);
            set(&out, "framesProduced", *frames_produced);
            set(&out, "reason", silence_reason(*dominant_reason));
            "audioSilent"
        }
        CallEvent::AudioCodecSwitched {
            from,
            to,
            source,
            packets_observed,
        } => {
            set(&out, "from", codec_name(*from));
            set(&out, "to", codec_name(*to));
            set(&out, "source", decision_source(*source));
            set(&out, "packetsObserved", *packets_observed);
            "audioCodecSwitched"
        }
        CallEvent::AudioCodecSourceIsFixed {
            sending,
            peer_expects,
            source,
        } => {
            set(&out, "sending", codec_name(*sending));
            set(&out, "peerExpects", codec_name(*peer_expects));
            set(&out, "source", decision_source(*source));
            "audioCodecSourceIsFixed"
        }
        CallEvent::AudioReceptionStalled { silent_for_ms } => {
            set(&out, "silentForMs", *silent_for_ms as f64);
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
            set_opt(&out, "detail", detail);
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
