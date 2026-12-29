//! Moves an open session one message forward. The caller passes the two chains
//! in use and gets them back, so the rest of the row stays outside.

use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use js_sys::{Array, Object, Reflect, Uint8Array};
use rand::{Rng, rngs::StdRng};
use wacore_libsignal::crypto::{ProviderCrypto, SymmetricCryptoProvider};
use wacore_libsignal::engine::{
    self, Chain, Engine, MessageKey, PendingPreKey, RandomSource, SessionMetadata, SessionRecord,
    SessionState,
    wire::{SignalMessageView, decode_public, tagged_key},
};
use wacore_libsignal::protocol::{CiphertextMessageType, SignalMessage, SignalProtocolError};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

use crate::node_crypto::{encryption_provider, on_bun, payload_provider};
use crate::node_curve::NodeCurve;
use crate::snapshot_api::{receive_error, signal_error};

/// Only a new ratchet needs randomness, and it asks once.
struct Random;

impl RandomSource for Random {
    fn fill(&mut self, out: &mut [u8]) -> engine::Result<()> {
        rand::make_rng::<StdRng>().fill_bytes(out);
        Ok(())
    }
}

fn decode<const N: usize>(value: &JsValue) -> Option<[u8; N]> {
    let value = Zeroizing::new(value.as_string()?);
    let mut bytes = Zeroizing::new([0; N]);
    (STANDARD
        .decode_slice(value.as_bytes(), bytes.as_mut_slice())
        .ok()?
        == N)
        .then_some(*bytes)
}

fn public(value: &JsValue) -> Option<[u8; 32]> {
    decode_public(&decode::<33>(value)?).ok()
}

fn encode(bytes: &[u8]) -> JsValue {
    JsValue::from_str(&Zeroizing::new(STANDARD.encode(bytes)))
}

/// An index the engine can still advance. JS numbers also hold what a counter can't.
fn counter(value: &JsValue) -> Option<u32> {
    const LAST: f64 = (u32::MAX - 2) as f64;
    let value = value.as_f64()?;
    (value.fract() == 0.0 && (0.0..=LAST).contains(&value)).then_some(value as u32)
}

// Keep encrypt, decrypt, Bun ratchet-change, and error formatting out of line so
// V8/JSC only tier up the small function actually being called on first use.
#[inline(never)]
fn step_encrypt(
    record: &mut SessionRecord,
    payload: &[u8],
    provider: &'static dyn SymmetricCryptoProvider,
) -> engine::Result<Vec<u8>> {
    let crypto = ProviderCrypto::new(provider);
    let mut random = Random;
    Engine::new(&crypto, &mut random).encrypt(record, payload)
}

#[inline(never)]
fn step_decrypt(
    record: &mut SessionRecord,
    payload: &[u8],
    provider: &'static dyn SymmetricCryptoProvider,
) -> engine::Result<Vec<u8>> {
    let crypto = ProviderCrypto::new(provider);
    let mut random = Random;
    Engine::new(&crypto, &mut random).decrypt(record, payload)
}

#[inline(never)]
fn step_decrypt_node_curve(
    record: &mut SessionRecord,
    payload: &[u8],
    ciphertext_len: usize,
) -> engine::Result<Vec<u8>> {
    // The native KeyObject has no explicit destroy operation. NodeCurve
    // drops its reference after each agreement, leaving reclamation to GC.
    let curve = NodeCurve::new(ciphertext_len);
    Engine::new(&curve, &mut Random).decrypt(record, payload)
}

#[inline(never)]
fn invalid_whisper_error(payload: &[u8]) -> Option<Array> {
    let error = SignalMessage::try_from(bytes::Bytes::copy_from_slice(payload)).err()?;
    Some(Array::of1(&JsValue::from_str(&format!(
        "decryptWhisper: invalid message: {error}"
    ))))
}

#[inline(never)]
fn decrypt_failure(error: engine::Error, counter: u32) -> Array {
    let kind = CiphertextMessageType::Whisper;
    // A failed candidate is expected when a later archive can open it.
    let error = match error {
        engine::Error::Authentication => SignalProtocolError::BadMac(kind),
        error => receive_error(error, kind, counter),
    };
    Array::of1(&signal_error("decryptWhisper failed", error))
}

/// Internal to libsignal. `ts/snapshot-operations.ts` describes the arguments
/// and what the caller has to do.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen(js_name = advanceSession, unchecked_return_type = "[output: Uint8Array, keys: [string, string, string, string, string, string], counters: [number, number, number], skipped?: number | string[]] | [error: string] | undefined")]
pub fn advance_session(
    sending: bool,
    local_identity: &[u8],
    peer_identity: &[u8],
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] keys: Vec<JsValue>,
    #[wasm_bindgen(unchecked_param_type = "readonly number[]")] counters: Vec<JsValue>,
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] older: Vec<JsValue>,
    payload: Vec<u8>,
    #[wasm_bindgen(unchecked_optional_param_type = "Readonly<Record<string, string>>")]
    skipped: JsValue,
) -> Option<Array> {
    let payload = Zeroizing::new(payload);
    if keys.len() < 6 || counters.len() < 3 {
        return None;
    }
    let root = &keys[0];
    let private = &keys[1];
    let our_ratchet = &keys[2];
    let our_key = &keys[3];
    let their_ratchet = &keys[4];
    let their_key = &keys[5];
    let previous_counter = counter(&counters[0])?;
    let our_index = counter(&counters[1])?;
    let their_index = counter(&counters[2])?;
    let local_identity = decode_public(local_identity).ok()?;
    let remote_identity = decode_public(peer_identity).ok()?;
    if older.iter().any(|key| !key.is_string()) {
        return None;
    }

    if sending {
        let mut local_registration = 0;
        let mut pending_pre_key = None;
        if keys.len() == 7 && counters.len() == 6 {
            public(their_ratchet)?;
            if their_key.as_string().as_deref() != Some("") {
                decode::<32>(their_key)?;
            }
            local_registration = counter(&counters[3])?;
            let signed_pre_key_id = counter(&counters[4])?;
            if signed_pre_key_id > i32::MAX as u32 {
                return None;
            }
            let pre_key_raw = counters[5].as_f64()?;
            let pre_key_id = if pre_key_raw == -1.0 {
                None
            } else {
                Some(counter(&counters[5])?)
            };
            pending_pre_key = Some(Arc::new(PendingPreKey {
                pre_key_id,
                signed_pre_key_id: Some(signed_pre_key_id as i32),
                base_key: public(&keys[6])?,
                kyber_pre_key_id: None,
                kyber_ciphertext: None,
            }));
        } else if keys.len() == 6 && counters.len() == 3 {
            public(their_ratchet)?;
            decode::<32>(their_key)?;
        } else {
            return None;
        }
        let mut sender = Chain::new(
            public(our_ratchet)?,
            Some(decode(private)?),
            decode(our_key)?,
        );
        sender.index = our_index;
        let mut record = SessionRecord {
            current: Some(SessionState {
                metadata: SessionMetadata {
                    version: 3,
                    local_identity,
                    remote_identity,
                    previous_counter,
                    root: decode(root)?,
                    local_registration,
                    remote_registration: 0,
                    needs_refresh: false,
                    alice_base_key: None,
                    alice_base_key_tagged: false,
                    pending_key_exchange: None,
                }
                .into(),
                sender: Some(sender),
                receivers: Vec::new(),
                pending_pre_key,
            }),
            ..Default::default()
        };
        record.reservation.waive();
        let output =
            Zeroizing::new(step_encrypt(&mut record, &payload, encryption_provider(payload.len())).ok()?);
        let state = record.current.as_ref()?;
        let sender = state.sender.as_ref()?;
        if sender.exhausted {
            return None;
        }
        let out_keys = Array::from_iter(keys.into_iter().take(6));
        out_keys.set(3, encode(&sender.key));
        return Some(Array::of3(
            &Uint8Array::from(output.as_slice()),
            &out_keys,
            &Array::of3(
                &state.previous_counter.into(),
                &sender.index.into(),
                &their_index.into(),
            ),
        ));
    }

    if keys.len() != 6 || counters.len() != 3 {
        return None;
    }
    let mut sender = Chain::new(
        public(our_ratchet)?,
        Some(decode(private)?),
        decode(our_key)?,
    );
    sender.index = our_index;
    let mut receiver = Chain::new(public(their_ratchet)?, None, decode(their_key)?);
    receiver.index = their_index;

    let message = match SignalMessageView::decode(&payload) {
        Ok(message) => message,
        Err(_) if !skipped.is_undefined() => return invalid_whisper_error(&payload),
        Err(_) => return None,
    };
    let ciphertext_len = message.ciphertext.len();
    let provider = payload_provider(ciphertext_len);
    let mut index = None;
    let mut consumed = None;
    let mut use_node_curve = false;
    let mut changed = false;
    let next = if message.ratchet == receiver.ratchet {
        their_index
    } else if older.contains(&encode(&tagged_key(&message.ratchet))) {
        return None;
    } else {
        changed = true;
        use_node_curve = on_bun();
        0
    };
    if !skipped.is_undefined() {
        let keys = skipped.dyn_ref::<Object>()?;
        index = Some(message.counter);
        if message.counter < next {
            // An inherited property must never supply a message key.
            let field =
                Reflect::get_own_property_descriptor(keys, &message.counter.into()).ok()?;
            if !field.is_undefined()
                && Reflect::get(&field, &"enumerable".into()).ok()?.is_truthy()
            {
                let value = Reflect::get(&field, &"value".into()).ok()?;
                let seed = decode(&value)?;
                receiver.skipped.push_back(MessageKey::Seed {
                    index: message.counter,
                    seed,
                });
                consumed = Some(message.counter);
            }
        } else if message.counter > next {
            // Leave extended retention and pruning to the complete record.
            let kept = if changed {
                0
            } else {
                Reflect::own_keys(keys).ok()?.length()
            };
            let gap = message.counter - next;
            if gap > (engine::MAX_SKIPPED as u32).saturating_sub(kept)
                && (gap <= engine::PEER_FUTURE_LIMIT || local_identity == remote_identity)
            {
                return None;
            }
        }
    } else if message.counter != next {
        return None;
    }

    let mut record = SessionRecord {
        current: Some(SessionState {
            metadata: SessionMetadata {
                version: 3,
                local_identity,
                remote_identity,
                previous_counter,
                root: decode(root)?,
                local_registration: 0,
                remote_registration: 0,
                needs_refresh: false,
                alice_base_key: None,
                alice_base_key_tagged: false,
                pending_key_exchange: None,
            }
            .into(),
            sender: Some(sender),
            receivers: vec![receiver],
            pending_pre_key: None,
        }),
        ..Default::default()
    };
    record.reservation.waive();

    let output = if use_node_curve {
        step_decrypt_node_curve(&mut record, &payload, ciphertext_len)
    } else {
        step_decrypt(&mut record, &payload, provider)
    };
    let output = match output {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(error) => return Some(decrypt_failure(error, index?)),
    };

    let state = record.current.as_ref()?;
    let (sender, receiver) = (state.sender.as_ref()?, state.receivers.last()?);
    if sender.exhausted || receiver.exhausted {
        return None;
    }
    // On an existing chain five of the canonical strings are unchanged.
    let keys = Array::from_iter(keys);
    if changed {
        keys.set(0, encode(&state.root));
        keys.set(1, encode(sender.private.as_ref()?));
        keys.set(2, encode(&tagged_key(&sender.ratchet)));
        keys.set(3, encode(&sender.key));
        keys.set(4, encode(&tagged_key(&receiver.ratchet)));
    }
    if consumed.is_none() {
        keys.set(5, encode(&receiver.key));
    }
    let result = Array::of3(
        &Uint8Array::from(output.as_slice()),
        &keys,
        &Array::of3(
            &state.previous_counter.into(),
            &sender.index.into(),
            &receiver.index.into(),
        ),
    );
    if let Some(counter) = consumed {
        result.push(&counter.into());
    } else if !receiver.skipped.is_empty() {
        let seeds = Array::new();
        for key in receiver.skipped.iter() {
            let MessageKey::Seed { seed, .. } = key else {
                return None;
            };
            seeds.push(&encode(seed));
        }
        result.push(&seeds);
    }
    Some(result)
}
