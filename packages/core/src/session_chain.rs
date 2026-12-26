//! A v1 row with an established chain can advance without importing and
//! projecting the rest of the record. Return only the two things that change:
//! the next chain key and the payload. The caller owns the lock and commits
//! the updated row before releasing the payload.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use js_sys::{Array, Uint8Array};
use wacore_libsignal::crypto::ProviderCrypto;
use wacore_libsignal::engine::{
    self, Chain, Engine, RandomSource, SessionMetadata, SessionRecord, SessionState,
    wire::{SignalMessageView, decode_public},
};
use wasm_bindgen::prelude::*;

use crate::node_crypto::{encryption_provider, payload_provider};

// This path never sets up a session or performs a DH ratchet.
struct NoRandom;
impl RandomSource for NoRandom {
    fn fill(&mut self, _: &mut [u8]) -> engine::Result<()> {
        Err(engine::Error::MissingKey)
    }
}

fn decode<const N: usize>(value: &str) -> Option<[u8; N]> {
    let mut result = [0; N];
    (STANDARD.decode_slice(value, &mut result).ok()? == N).then_some(result)
}

/// Internal to libsignal. An undefined result leaves the full snapshot operation
/// responsible for the transition, including error reporting and skipped keys.
#[wasm_bindgen(js_name = advanceSessionChain, unchecked_return_type = "[Uint8Array, string] | undefined")]
#[allow(clippy::too_many_arguments)]
pub fn advance_session_chain(
    sending: bool,
    local: &[u8],
    peer: &[u8],
    remote_identity: &str,
    ratchet_key: &str,
    chain_key: &str,
    index: u32,
    previous_counter: u32,
    payload: &[u8],
) -> Option<Array> {
    let remote_identity = decode_public(&decode::<33>(remote_identity)?).ok()?;
    if decode_public(peer).ok()? != remote_identity {
        return None;
    }
    let ratchet = decode_public(&decode::<33>(ratchet_key)?).ok()?;
    let provider = if sending {
        encryption_provider(payload.len())
    } else {
        let message = SignalMessageView::decode(payload).ok()?;
        if message.ratchet != ratchet || message.counter != index {
            return None;
        }
        payload_provider(message.ciphertext.len())
    };

    // No root or private keys cross the boundary. With no sender on receive
    // the engine cannot enter a new ratchet, even on unexpected input.
    let mut state = SessionState {
        metadata: SessionMetadata {
            version: 3,
            local_identity: decode_public(local).ok()?,
            remote_identity,
            previous_counter,
            root: [0; 32],
            local_registration: 0,
            remote_registration: 0,
            needs_refresh: false,
            alice_base_key: None,
            alice_base_key_tagged: false,
            pending_key_exchange: None,
        }
        .into(),
        sender: None,
        receivers: Vec::new(),
        pending_pre_key: None,
    };
    let mut chain = Chain::new(ratchet, None, decode(chain_key)?);
    chain.index = index;
    if sending {
        state.sender = Some(chain);
    } else {
        state.receivers = vec![chain];
    }
    let mut record = SessionRecord {
        current: Some(state),
        ..Default::default()
    };
    record.reservation.waive();
    let crypto = ProviderCrypto::new(provider);
    let mut random = NoRandom;
    let mut engine = Engine::new(&crypto, &mut random);
    let output = if sending {
        let bytes = engine.encrypt(&mut record, payload).ok()?;
        SignalMessageView::decode(&bytes).ok()?;
        bytes
    } else {
        engine.decrypt(&mut record, payload).ok()?
    };
    let state = record.current.as_ref()?;
    let next = if sending {
        state.sender.as_ref()?
    } else {
        state.receivers.first()?
    };
    Some(Array::of2(
        &Uint8Array::from(output.as_slice()),
        &JsValue::from_str(&STANDARD.encode(next.key)),
    ))
}
