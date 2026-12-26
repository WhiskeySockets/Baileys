//! Advance a canonical v1 row without importing and projecting inactive chains.
//! Return only changed fields. The caller owns the lock and commits the
//! updated row before releasing the payload.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use js_sys::{Array, Uint8Array};
use rand::{Rng, rngs::StdRng};
use wacore_libsignal::crypto::ProviderCrypto;
use wacore_libsignal::engine::{
    self, Chain, Engine, RandomSource, SessionMetadata, SessionRecord, SessionState,
    wire::{SignalMessageView, decode_public, tagged_key},
};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

use crate::node_crypto::{encryption_provider, payload_provider};

// An established chain never needs fresh randomness.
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

// The base64 text belongs to the JS row. Scrub the temporary Rust copy.
fn encoded_key(bytes: &[u8]) -> JsValue {
    let encoded = Zeroizing::new(STANDARD.encode(bytes));
    JsValue::from_str(&encoded)
}

fn session(
    local: &[u8],
    peer: &[u8],
    remote_identity: &str,
    previous_counter: u32,
    root: [u8; 32],
) -> Option<SessionState> {
    let remote_identity = decode_public(&decode::<33>(remote_identity)?).ok()?;
    if decode_public(peer).ok()? != remote_identity {
        return None;
    }
    Some(SessionState {
        metadata: SessionMetadata {
            version: 3,
            local_identity: decode_public(local).ok()?,
            remote_identity,
            previous_counter,
            root,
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
    })
}

/// Internal to libsignal. An undefined result leaves the full snapshot operation
/// responsible for the transition, including error reporting and skipped keys.
#[wasm_bindgen(js_name = advanceSessionChain, unchecked_return_type = "[output: Uint8Array, nextKey: string] | undefined")]
#[allow(clippy::too_many_arguments)]
pub fn advance_session_chain(
    sending: bool,
    local: &[u8],
    peer: &[u8],
    remote_identity: &str,
    ratchet_key: &str,
    chain_key: String,
    index: u32,
    previous_counter: u32,
    payload: Vec<u8>,
) -> Option<Array> {
    // Take ownership of the wasm-bindgen input buffers so early returns
    // also erase them. The caller's JS arrays are independent copies.
    let chain_key = Zeroizing::new(chain_key);
    let plaintext;
    let payload = if sending {
        plaintext = Zeroizing::new(payload);
        plaintext.as_slice()
    } else {
        payload.as_slice()
    };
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
    let mut state = session(local, peer, remote_identity, previous_counter, [0; 32])?;
    let mut chain = Chain::new(ratchet, None, decode(&chain_key)?);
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
        Uint8Array::from(bytes.as_slice())
    } else {
        let plaintext = Zeroizing::new(engine.decrypt(&mut record, payload).ok()?);
        Uint8Array::from(plaintext.as_slice())
    };
    let state = record.current.as_ref()?;
    let next = if sending {
        state.sender.as_ref()?
    } else {
        state.receivers.first()?
    };
    Some(Array::of2(&output, &encoded_key(&next.key)))
}

struct ReplyRandom(StdRng);
impl RandomSource for ReplyRandom {
    fn fill(&mut self, out: &mut [u8]) -> engine::Result<()> {
        self.0.fill_bytes(out);
        Ok(())
    }
}

/// Internal to libsignal. Open message zero on a previously unseen ratchet.
/// The engine authenticates before generating a fresh reply key. Existing
/// receivers are unchanged except for eviction, handled by the v1 projector.
#[wasm_bindgen(js_name = receiveSessionRatchet, unchecked_return_type = "[plaintext: Uint8Array, receiver: string, receivingKey: string, sender: string, senderPrivate: string, sendingKey: string, root: string, previousCounter: number] | undefined")]
#[allow(clippy::too_many_arguments)]
pub fn receive_session_ratchet(
    local: &[u8],
    peer: &[u8],
    remote_identity: &str,
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] names: &Array,
    sender_private: String,
    sender_index: u32,
    root: String,
    payload: &[u8],
) -> Result<Option<Array>, JsValue> {
    let sender_private = Zeroizing::new(sender_private);
    let root = Zeroizing::new(root);
    let Some((mut record, remote, provider)) = prepare_ratchet(
        local,
        peer,
        remote_identity,
        names,
        &sender_private,
        sender_index,
        &root,
        payload,
    ) else {
        return Ok(None);
    };
    let mut random = ReplyRandom(rand::make_rng());
    let plaintext = Engine::new(&provider, &mut random)
        .decrypt(&mut record, payload)
        .map_err(|err| {
            // Once the engine has attempted the ratchet, failure is terminal.
            // In particular, never retry a rejected shared secret in a snapshot.
            use wacore_libsignal::protocol::{
                CiphertextMessageType::Whisper, error::SignalProtocolError as P,
            };
            let error = match err {
                engine::Error::Authentication => P::BadMac(Whisper),
                engine::Error::Crypto => {
                    P::Crypto(wacore_libsignal::crypto::CryptoProviderError::BackendFailed)
                }
                engine::Error::InvalidCiphertext => {
                    P::InvalidMessage(Whisper, "invalid ciphertext padding")
                }
                engine::Error::Version => P::UnrecognizedMessageVersion(3),
                other => other.into(),
            };
            crate::snapshot_api::signal_error("decryptWhisper failed", error)
        })?;
    let plaintext = Zeroizing::new(plaintext);
    Ok(project_ratchet(&record, remote, &plaintext))
}

#[allow(clippy::too_many_arguments)]
fn prepare_ratchet(
    local: &[u8],
    peer: &[u8],
    remote_identity: &str,
    names: &Array,
    private: &str,
    sender_index: u32,
    root: &str,
    payload: &[u8],
) -> Option<(SessionRecord, JsValue, crate::node_curve::NodeCurve)> {
    let message = SignalMessageView::decode(payload).ok()?;
    let remote = JsValue::from_str(&STANDARD.encode(tagged_key(&message.ratchet)));
    // Omitting the old receivers is safe only when none matches the frame.
    // A gap would also require projecting skipped message keys.
    if message.counter != 0 || names.includes(&remote, 0) {
        return None;
    }
    let mut state = session(local, peer, remote_identity, 0, decode(root)?)?;
    let public = decode_public(&decode::<33>(&names.get(0).as_string()?)?).ok()?;
    // A new ratchet replaces this chain without using its symmetric key.
    let mut sender = Chain::new(public, Some(decode(private)?), [0; 32]);
    sender.index = sender_index;
    state.sender = Some(sender);
    let mut record = SessionRecord {
        current: Some(state),
        ..Default::default()
    };
    record.reservation.waive();
    let provider =
        crate::node_curve::NodeCurve::for_ratchet(message.ciphertext.len(), message.ratchet);
    Some((record, remote, provider))
}

fn project_ratchet(record: &SessionRecord, remote: JsValue, plaintext: &[u8]) -> Option<Array> {
    let state = record.current.as_ref()?;
    let receiver = state.receivers.first()?;
    let sender = state.sender.as_ref()?;
    let result = Array::of2(&Uint8Array::from(plaintext), &remote);
    for bytes in [
        receiver.key.as_slice(),
        &tagged_key(&sender.ratchet),
        sender.private.as_ref()?,
        &sender.key,
        &state.root,
    ] {
        result.push(&encoded_key(bytes));
    }
    result.push(&state.previous_counter.into());
    Some(result)
}
