//! Signal operations as pure functions: snapshot in, changeset out.
//!
//! The caller locks the peer address, loads everything the operation can need,
//! calls one of these, and writes the returned changes back. Operations use
//! the snapshot for all storage access. Large pairwise payloads can use
//! synchronous Node crypto without calling back into the key store.
//!
//! Effects the core reports (a consumed pre-key, a replaced identity) travel in
//! the changeset instead of being applied behind the caller's back, which is
//! what lets the whole operation land as one durable write.

use js_sys::Reflect;
use rand::rngs::StdRng;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use tsify::Tsify;
use wasm_bindgen::prelude::*;

use wacore_libsignal::engine::{
    self, Engine, RustCrypto,
    wire::{SignalMessageView, tagged_key},
};
use wacore_libsignal::protocol::{
    CiphertextMessageType, IdentityKey, IdentityKeyPair, KeyPair, PreKeyBundle, PreKeyId,
    PreKeyRecord, PreKeySignalMessage, PrivateKey, PublicKey as CorePublicKey, SessionRecord,
    SignalMessage, SignalProtocolError, SignedPreKeyId, SignedPreKeyRecord, Timestamp,
    UsePQRatchet, message_decrypt_prekey_with_provider, message_decrypt_signal_with_provider,
    message_encrypt_serialized_with_provider, process_prekey_bundle,
};

use crate::curve::decode_public_key;
use crate::js_input;
use crate::legacy_session::{
    LegacySessionProjectionV1, LegacySnapshotSession, import_legacy_snapshot,
    project_legacy_session, retained_key_limit,
};
use crate::node_crypto::{encryption_provider, on_bun, payload_provider};
use crate::node_curve::{NodeCurve, SessionRandom};
use crate::protocol_address::ProtocolAddress;
use crate::snapshot_store::{SnapshotChanges, SnapshotStore};
use bytes::Bytes;

fn err(context: &str, detail: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&format!("{context}: {detail}"))
}

// The upstream protocol keeps message_error private.
pub(super) fn receive_error(
    error: wacore_libsignal::engine::Error,
    kind: CiphertextMessageType,
    counter: u32,
) -> SignalProtocolError {
    use SignalProtocolError as P;
    use wacore_libsignal::engine::Error as E;
    match error {
        E::Authentication => {
            log::warn!("MAC verification failed");
            P::BadMac(kind)
        }
        E::Duplicate => P::DuplicatedMessage(0, counter),
        E::ClosedChain => P::InvalidSessionStructure("receiver chain is closed".into()),
        E::FutureMessage => P::InvalidMessage(kind, "message counter exceeds future limit"),
        E::InvalidCiphertext => P::InvalidMessage(kind, "invalid ciphertext padding"),
        E::Crypto => P::Crypto(wacore_libsignal::crypto::CryptoProviderError::BackendFailed),
        E::Encoding(_) => P::InvalidProtobufEncoding,
        E::Version => P::UnrecognizedMessageVersion(3),
        other => other.into(),
    }
}

pub(super) fn signal_error(context: &str, error: SignalProtocolError) -> JsValue {
    match error {
        SignalProtocolError::SessionNotFound(_) => err(context, "SessionNotFound"),
        SignalProtocolError::BadMac(_) => err(context, "BadMac"),
        SignalProtocolError::InvalidMessage(kind, reason) => {
            err(context, format_args!("InvalidMessage({kind:?}, {reason})"))
        }
        SignalProtocolError::DuplicatedMessage(chain, counter) => err(
            context,
            format_args!("DuplicatedMessage({chain}, {counter})"),
        ),
        error => err(context, error),
    }
}

fn normalize_peer_identity(bytes: Vec<u8>) -> Vec<u8> {
    if bytes.len() == 32 {
        let mut out = Vec::with_capacity(33);
        out.push(0x05);
        out.extend_from_slice(&bytes);
        return out;
    }

    bytes
}

#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotKeyPair {
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub public: Vec<u8>,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub private: Vec<u8>,
}

impl SnapshotKeyPair {
    fn into_core(self, context: &str) -> Result<KeyPair, JsValue> {
        let public = decode_public_key(&self.public).map_err(|e| err(context, e))?;
        let private = PrivateKey::deserialize(&self.private).map_err(|e| err(context, e))?;
        Ok(KeyPair::new(public, private))
    }
}

#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPreKey {
    pub id: u32,
    pub key_pair: SnapshotKeyPair,
}

#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSignedPreKey {
    pub id: u32,
    pub key_pair: SnapshotKeyPair,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub signature: Vec<u8>,
}

/// Everything an operation may read. Anything absent does not exist as far as
/// the operation is concerned.
#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SignalSnapshot {
    pub identity: SnapshotKeyPair,
    pub registration_id: u32,
    #[tsify(optional, type = "Uint8Array")]
    #[serde(default)]
    pub session: Option<serde_bytes::ByteBuf>,
    #[tsify(optional)]
    #[serde(default)]
    pub legacy_session: Option<LegacySnapshotSession>,
    #[tsify(optional)]
    #[serde(default)]
    /// Require a legacy representation for updated session rows. If projection
    /// fails, the caller keeps the stored row and receives no changeset.
    pub project_legacy_session: bool,
    #[tsify(optional, type = "Uint8Array")]
    #[serde(default)]
    pub peer_identity: Option<serde_bytes::ByteBuf>,
    #[serde(default)]
    pub pre_keys: Vec<SnapshotPreKey>,
    #[serde(default)]
    pub signed_pre_keys: Vec<SnapshotSignedPreKey>,
}

/// What to write back. Every field is optional on purpose: absent means the
/// operation did not touch that record, so the caller must not rewrite it.
#[derive(Serialize, Tsify, Default)]
#[serde(rename_all = "camelCase")]
pub struct SignalChanges {
    #[tsify(optional, type = "Uint8Array")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<serde_bytes::ByteBuf>,
    #[tsify(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_session: Option<LegacySnapshotSession>,
    /// The peer's identity changed, so the session built on the old one is void:
    /// delete the session row and do not write `session`.
    pub session_cleared: bool,
    #[tsify(optional, type = "Uint8Array")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<serde_bytes::ByteBuf>,
    /// A one-time pre-key this operation consumed. Delete it together with the
    /// session write, never before — see the core's `consumed_prekey_id` note.
    #[tsify(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed_pre_key_id: Option<u32>,
}

impl From<SnapshotChanges> for SignalChanges {
    fn from(c: SnapshotChanges) -> Self {
        Self {
            session: c.session.map(serde_bytes::ByteBuf::from),
            legacy_session: None,
            session_cleared: c.session_cleared,
            identity: c.identity.map(serde_bytes::ByteBuf::from),
            removed_pre_key_id: c.removed_pre_key,
        }
    }
}

#[derive(Serialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct DecryptOutput {
    #[tsify(type = "Uint8Array")]
    pub plaintext: serde_bytes::ByteBuf,
    pub changes: SignalChanges,
}

#[derive(Serialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct EncryptOutput {
    #[tsify(type = "Uint8Array")]
    pub ciphertext: serde_bytes::ByteBuf,
    /// libsignal message type: 3 = prekey message, 2 = whisper message.
    pub message_type: u8,
    pub changes: SignalChanges,
}

/// The stored session is the one part a caller can do without, so a damaged one
/// is named: `snapshot.session` and `snapshot.legacySession` are the prefixes
/// the JS side acts on.
fn read_snapshot(value: JsValue) -> Result<SignalSnapshot, JsValue> {
    let result = js_input::read("snapshot", value.clone());
    if result.is_err() {
        let field = |name: &str| Reflect::get(&value, &JsValue::from_str(name));
        js_input::read::<Option<serde_bytes::ByteBuf>>("snapshot.session", field("session")?)?;
        js_input::read::<Option<LegacySnapshotSession>>(
            "snapshot.legacySession",
            field("legacySession")?,
        )?;
    }
    result
}

/// Snapshot operations never wait, so exports run them to the end instead of
/// queueing them. A failure then reaches its caller, and can't stop the other
/// futures wasm-bindgen would run in the same turn.
pub(crate) fn complete<T, E>(
    operation: impl Future<Output = Result<T, E>>,
    pending: impl FnOnce() -> E,
) -> Result<T, E> {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => Err(pending()),
    }
}

pub(crate) const PENDING: &str = "session operation waited for something";

fn run<T: Tsify + Serialize>(
    operation: impl Future<Output = Result<T, JsValue>>,
) -> Result<JsValue, JsValue> {
    let output = complete(operation, || JsValue::from_str(PENDING))?;
    js_input::write("result", &output)
}

fn build_store(snapshot: SignalSnapshot) -> Result<(SnapshotStore, Option<u32>), JsValue> {
    let identity_key = decode_public_key(&snapshot.identity.public)
        .map(IdentityKey::new)
        .map_err(|e| err("snapshot.identity.public", e))?;
    let identity_private = PrivateKey::deserialize(&snapshot.identity.private)
        .map_err(|e| err("snapshot.identity.private", e))?;

    let (session, skipped_key_limit) = if let Some(bytes) = snapshot.session {
        if snapshot.legacy_session.is_some() {
            return Err(JsValue::from_str("snapshot contains two session records"));
        }
        let record =
            SessionRecord::deserialize(bytes.as_ref()).map_err(|e| err("snapshot.session", e))?;
        let limit = if snapshot.project_legacy_session {
            retained_key_limit(&bytes)?
        } else {
            None
        };
        (Some(record), limit)
    } else if let Some(legacy) = snapshot.legacy_session {
        let (record, limit) = import_legacy_snapshot(
            legacy,
            identity_key,
            snapshot.registration_id,
            "snapshot.legacySession",
        )?;
        (Some(record), limit)
    } else {
        (None, None)
    };

    let store = SnapshotStore::new(
        IdentityKeyPair::new(identity_key, identity_private),
        snapshot.registration_id,
    );
    store.project_legacy_session(snapshot.project_legacy_session);
    if let Some(record) = session {
        store.with_session(record);
    }

    if let Some(bytes) = snapshot.peer_identity {
        store.with_peer_identity_bytes(normalize_peer_identity(bytes.into_vec()));
    }

    for pre_key in snapshot.pre_keys {
        let pair = pre_key.key_pair.into_core("snapshot.preKeys")?;
        store.with_pre_key(
            pre_key.id,
            PreKeyRecord::new(PreKeyId::from(pre_key.id), &pair),
        );
    }

    for signed in snapshot.signed_pre_keys {
        let pair = signed.key_pair.into_core("snapshot.signedPreKeys")?;
        store.with_signed_pre_key(
            signed.id,
            SignedPreKeyRecord::new(
                SignedPreKeyId::from(signed.id),
                Timestamp::from_epoch_millis(0),
                &pair,
                &signed.signature,
            )
            .map_err(|e| err("snapshot.signedPreKeys", e))?,
        );
    }

    Ok((store, skipped_key_limit))
}

fn take_changes(
    store: &SnapshotStore,
    skipped_key_limit: Option<u32>,
) -> Result<SignalChanges, JsValue> {
    let mut changes = SignalChanges::from(store.take_changes());
    if let Some(record) = store.take_session_to_project() {
        match project_legacy_session(record)? {
            LegacySessionProjectionV1::Projected { record } => {
                changes.legacy_session = Some(LegacySnapshotSession::from_projection(
                    record,
                    skipped_key_limit,
                ));
            }
            LegacySessionProjectionV1::Unrepresentable { issue } => {
                return Err(err(
                    "session cannot be persisted in the legacy format",
                    format_args!("state {}", issue.session),
                ));
            }
        }
    }
    Ok(changes)
}

fn try_decrypt_whisper_native_curve(
    snapshot: &SignalSnapshot,
    raw_ciphertext: &[u8],
    rng: &mut StdRng,
) -> Option<DecryptOutput> {
    if snapshot.project_legacy_session
        || snapshot.legacy_session.is_some()
        || !snapshot.pre_keys.is_empty()
        || !snapshot.signed_pre_keys.is_empty()
    {
        return None;
    }
    let session_bytes = snapshot.session.as_ref()?;
    let peer_identity = snapshot.peer_identity.as_ref()?;
    decode_public_key(&snapshot.identity.public).ok()?;
    PrivateKey::deserialize(&snapshot.identity.private).ok()?;

    let view = SignalMessageView::decode(raw_ciphertext).ok()?;
    let mut record =
        engine::codec::decode_session_record(&RustCrypto, session_bytes.as_ref()).ok()?;
    let expected_peer = normalize_peer_identity(peer_identity.to_vec());
    let current = record.current.as_ref()?;
    if tagged_key(&current.remote_identity).as_slice() != expected_peer.as_slice() {
        return None;
    }

    record.reservation.waive();
    let crypto = NodeCurve::new(view.ciphertext.len());
    let plaintext = Engine::new(&crypto, &mut SessionRandom(rng))
        .decrypt(&mut record, raw_ciphertext)
        .ok()?;
    let active = record.current.as_ref()?;
    if tagged_key(&active.remote_identity).as_slice() != expected_peer.as_slice() {
        return None;
    }
    let encoded = engine::codec::encode_session_record(&record);
    Some(DecryptOutput {
        plaintext: serde_bytes::ByteBuf::from(plaintext),
        changes: SignalChanges {
            session: Some(serde_bytes::ByteBuf::from(encoded)),
            legacy_session: None,
            session_cleared: false,
            identity: None,
            removed_pre_key_id: None,
        },
    })
}

#[wasm_bindgen(js_name = decryptWhisperWithSnapshot, unchecked_return_type = "DecryptOutput")]
pub fn decrypt_whisper_with_snapshot_wasm(
    #[wasm_bindgen(unchecked_param_type = "SignalSnapshot")] snapshot: JsValue,
    address: &ProtocolAddress,
    ciphertext: Vec<u8>,
) -> Result<JsValue, JsValue> {
    let snapshot = read_snapshot(snapshot)?;
    if on_bun() {
        let mut rng = rand::make_rng::<StdRng>();
        if let Some(output) = try_decrypt_whisper_native_curve(&snapshot, &ciphertext, &mut rng) {
            return js_input::write("result", &output);
        }
    }
    run(decrypt_whisper(snapshot, address, Bytes::from(ciphertext)))
}

pub async fn decrypt_whisper_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: &[u8],
) -> Result<DecryptOutput, JsValue> {
    decrypt_whisper(snapshot, address, ciphertext).await
}

async fn decrypt_whisper(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: impl TryInto<SignalMessage, Error = SignalProtocolError>,
) -> Result<DecryptOutput, JsValue> {
    let (store, skipped_key_limit) = build_store(snapshot)?;
    let message = ciphertext
        .try_into()
        .map_err(|e| err("decryptWhisper: invalid message", e))?;

    let mut sessions = store.clone();
    let mut identities = store.clone();

    let result = message_decrypt_signal_with_provider(
        payload_provider(message.body().len()),
        &message,
        &address.0,
        &mut sessions,
        &mut identities,
        &mut rand::make_rng::<StdRng>(),
    )
    .await
    .map_err(|e| signal_error("decryptWhisper failed", e))?;

    Ok(DecryptOutput {
        plaintext: serde_bytes::ByteBuf::from(result.plaintext),
        changes: take_changes(&store, skipped_key_limit)?,
    })
}

#[wasm_bindgen(js_name = decryptPreKeyWithSnapshot, unchecked_return_type = "DecryptOutput")]
pub fn decrypt_prekey_with_snapshot_wasm(
    #[wasm_bindgen(unchecked_param_type = "SignalSnapshot")] snapshot: JsValue,
    address: &ProtocolAddress,
    ciphertext: Vec<u8>,
) -> Result<JsValue, JsValue> {
    let snapshot = read_snapshot(snapshot)?;
    run(decrypt_prekey(snapshot, address, Bytes::from(ciphertext)))
}

pub async fn decrypt_prekey_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: &[u8],
) -> Result<DecryptOutput, JsValue> {
    decrypt_prekey(snapshot, address, ciphertext).await
}

async fn decrypt_prekey(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: impl TryInto<PreKeySignalMessage, Error = SignalProtocolError>,
) -> Result<DecryptOutput, JsValue> {
    let native = crate::fresh_session::enabled(&snapshot);
    let (mut store, skipped_key_limit) = build_store(snapshot)?;
    let message = ciphertext
        .try_into()
        .map_err(|e| err("decryptPreKey: invalid message", e))?;

    let mut rng = rand::make_rng::<StdRng>();
    let (plaintext, consumed_prekey_id) = if native {
        crate::fresh_session::receive(&mut store, &address.0, &message, &mut rng)
            .await
            .map(|plaintext| (plaintext, message.pre_key_id()))
    } else {
        message_decrypt_prekey_with_provider(
            payload_provider(message.message().body().len()),
            &message,
            &address.0,
            &mut store.clone(),
            &mut store.clone(),
            &mut store.clone(),
            &store,
            &mut rng,
            UsePQRatchet::No,
        )
        .await
        .map(|result| (result.plaintext, result.consumed_prekey_id))
    }
    .map_err(|e| signal_error("decryptPreKey failed", e))?;

    // The core reports the consumed pre-key instead of deleting it, so the
    // caller can drop it in the same write that makes the session durable. Only
    // overwrite when it names one: the store records the same effect if the
    // core ever removes the key itself, and that must not be dropped here.
    let mut changes = take_changes(&store, skipped_key_limit)?;
    if let Some(id) = consumed_prekey_id {
        changes.removed_pre_key_id = Some(u32::from(id));
    }

    Ok(DecryptOutput {
        plaintext: serde_bytes::ByteBuf::from(plaintext),
        changes,
    })
}

#[wasm_bindgen(js_name = encryptWithSnapshot, unchecked_return_type = "EncryptOutput")]
pub fn encrypt_with_snapshot_wasm(
    #[wasm_bindgen(unchecked_param_type = "SignalSnapshot")] snapshot: JsValue,
    address: &ProtocolAddress,
    plaintext: &[u8],
) -> Result<JsValue, JsValue> {
    let snapshot = read_snapshot(snapshot)?;
    run(encrypt_with_snapshot(snapshot, address, plaintext))
}

pub async fn encrypt_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    plaintext: &[u8],
) -> Result<EncryptOutput, JsValue> {
    let (store, skipped_key_limit) = build_store(snapshot)?;

    let mut sessions = store.clone();
    let mut identities = store.clone();

    let message = message_encrypt_serialized_with_provider(
        encryption_provider(plaintext.len()),
        plaintext,
        &address.0,
        &mut sessions,
        &mut identities,
    )
    .await
    .map_err(|e| signal_error("encrypt failed", e))?;

    let message_type = match message.message_type() {
        CiphertextMessageType::Whisper => 2,
        CiphertextMessageType::PreKey => 3,
        _ => return Err(err("encrypt failed", "unexpected pairwise message type")),
    };
    Ok(EncryptOutput {
        ciphertext: serde_bytes::ByteBuf::from(message.into_serialized()),
        message_type,
        changes: take_changes(&store, skipped_key_limit)?,
    })
}

/// A peer's published bundle, as the server hands it over.
#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotBundlePreKey {
    pub key_id: u32,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub public_key: Vec<u8>,
}

#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotBundleSignedPreKey {
    pub key_id: u32,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub public_key: Vec<u8>,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub signature: Vec<u8>,
}

#[derive(Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotBundle {
    pub registration_id: u32,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub identity_key: Vec<u8>,
    #[tsify(optional)]
    #[serde(default)]
    pub pre_key: Option<SnapshotBundlePreKey>,
    pub signed_pre_key: SnapshotBundleSignedPreKey,
}

#[derive(Serialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct BundleOutput {
    pub changes: SignalChanges,
}

/// Builds an outgoing session from a peer bundle. Same contract as the rest of
/// this module: nothing is written, everything comes back in `changes`.
#[wasm_bindgen(js_name = processBundleWithSnapshot, unchecked_return_type = "BundleOutput")]
pub fn process_bundle_with_snapshot_wasm(
    #[wasm_bindgen(unchecked_param_type = "SignalSnapshot")] snapshot: JsValue,
    address: &ProtocolAddress,
    #[wasm_bindgen(unchecked_param_type = "SnapshotBundle")] bundle: JsValue,
) -> Result<JsValue, JsValue> {
    let snapshot = read_snapshot(snapshot)?;
    let bundle = js_input::read("bundle", bundle)?;
    run(process_bundle_with_snapshot(snapshot, address, bundle))
}

pub async fn process_bundle_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    bundle: SnapshotBundle,
) -> Result<BundleOutput, JsValue> {
    let native = crate::fresh_session::enabled(&snapshot);
    let (mut store, skipped_key_limit) = build_store(snapshot)?;

    let pre_key = bundle
        .pre_key
        .map(|pk| {
            CorePublicKey::deserialize(&pk.public_key)
                .map(|key| (pk.key_id.into(), key))
                .map_err(|e| err("bundle.preKey", e))
        })
        .transpose()?;

    let signed_public = CorePublicKey::deserialize(&bundle.signed_pre_key.public_key)
        .map_err(|e| err("bundle.signedPreKey", e))?;
    let identity_key =
        IdentityKey::decode(&bundle.identity_key).map_err(|e| err("bundle.identityKey", e))?;

    let core_bundle = PreKeyBundle::new(
        bundle.registration_id,
        address.0.device_id(),
        pre_key,
        bundle.signed_pre_key.key_id.into(),
        signed_public,
        bundle.signed_pre_key.signature,
        identity_key,
    )
    .map_err(|e| err("bundle", e))?;

    let mut rng = rand::make_rng::<StdRng>();
    if native {
        crate::fresh_session::open(&mut store, &address.0, &core_bundle, &mut rng).await
    } else {
        process_prekey_bundle(
            &address.0,
            &mut store.clone(),
            &mut store.clone(),
            &core_bundle,
            &mut rng,
            UsePQRatchet::No,
        )
        .await
        .map(|_| ())
    }
    .map_err(|e| err("processBundle failed", format!("{e:?}")))?;

    Ok(BundleOutput {
        changes: take_changes(&store, skipped_key_limit)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;
    use wacore_libsignal::protocol::{
        CiphertextMessage, IdentityKeyPair, KeyPair, PreKeyBundle, SessionStore, Timestamp,
        UsePQRatchet, message_decrypt_prekey, message_encrypt, process_prekey_bundle,
    };
    use wasm_bindgen_test::wasm_bindgen_test as test;

    #[test]
    async fn native_curve_whisper_decrypt_matches_protocol() {
        let mut rng = StdRng::from_seed([42; 32]);
        let alice = IdentityKeyPair::generate(&mut rng);
        let bob = IdentityKeyPair::generate(&mut rng);
        let signed = KeyPair::generate(&mut rng);
        let sig = bob
            .private_key()
            .calculate_signature(&signed.public_key.serialize(), &mut rng)
            .unwrap();
        let addr_a = ProtocolAddress::new("alice".into(), 1.into()).unwrap();
        let addr_b = ProtocolAddress::new("bob".into(), 1.into()).unwrap();
        let bundle = PreKeyBundle::new(
            7,
            addr_b.0.device_id(),
            None,
            1u32.into(),
            signed.public_key,
            sig,
            *bob.identity_key(),
        )
        .unwrap();

        let store_a = SnapshotStore::new(alice.clone(), 11);
        process_prekey_bundle(
            &addr_b.0,
            &mut store_a.clone(),
            &mut store_a.clone(),
            &bundle,
            &mut rng,
            UsePQRatchet::No,
        )
        .await
        .unwrap();

        let first = message_encrypt(b"hi", &addr_b.0, &mut store_a.clone(), &mut store_a.clone())
            .await
            .unwrap();
        let CiphertextMessage::PreKeySignalMessage(pkmsg) = first else {
            panic!("expected pkmsg");
        };

        let store_b = SnapshotStore::new(bob.clone(), 7);
        store_b.with_signed_pre_key(
            1,
            SignedPreKeyRecord::new(1u32.into(), Timestamp::from_epoch_millis(0), &signed, &sig)
                .unwrap(),
        );
        message_decrypt_prekey(
            &pkmsg,
            &addr_a.0,
            &mut store_b.clone(),
            &mut store_b.clone(),
            &mut store_b.clone(),
            &store_b,
            &mut rng,
            UsePQRatchet::No,
        )
        .await
        .unwrap();

        // Bob replies (whisper message triggering a DH ratchet on Alice)
        let reply = message_encrypt(
            b"pong 1",
            &addr_a.0,
            &mut store_b.clone(),
            &mut store_b.clone(),
        )
        .await
        .unwrap();
        let session_bytes = store_a
            .load_session(&addr_b.0)
            .await
            .unwrap()
            .unwrap()
            .serialize()
            .unwrap();
        let make_snap = || SignalSnapshot {
            identity: SnapshotKeyPair {
                public: alice.public_key().serialize().to_vec(),
                private: alice.private_key().serialize().to_vec(),
            },
            registration_id: 11,
            session: Some(serde_bytes::ByteBuf::from(session_bytes.clone())),
            legacy_session: None,
            project_legacy_session: false,
            peer_identity: Some(serde_bytes::ByteBuf::from(
                bob.identity_key().serialize().to_vec(),
            )),
            pre_keys: Vec::new(),
            signed_pre_keys: Vec::new(),
        };

        let mut fast_rng = StdRng::from_seed([99; 32]);
        let fast =
            try_decrypt_whisper_native_curve(&make_snap(), reply.serialized(), &mut fast_rng)
                .expect("fast path should handle native whisper decrypt");
        assert_eq!(fast.plaintext.as_ref(), b"pong 1");
        assert!(fast.changes.session.is_some());
        assert!(fast.changes.identity.is_none());
        assert!(!fast.changes.session_cleared);

        // Second message on the same chain (no DH ratchet) must match byte-for-byte
        let reply2 = message_encrypt(
            b"pong 2",
            &addr_a.0,
            &mut store_b.clone(),
            &mut store_b.clone(),
        )
        .await
        .unwrap();
        let after_first = fast.changes.session.unwrap().into_vec();
        let make_snap2 = || SignalSnapshot {
            identity: SnapshotKeyPair {
                public: alice.public_key().serialize().to_vec(),
                private: alice.private_key().serialize().to_vec(),
            },
            registration_id: 11,
            session: Some(serde_bytes::ByteBuf::from(after_first.clone())),
            legacy_session: None,
            project_legacy_session: false,
            peer_identity: Some(serde_bytes::ByteBuf::from(
                bob.identity_key().serialize().to_vec(),
            )),
            pre_keys: Vec::new(),
            signed_pre_keys: Vec::new(),
        };
        let fast2 =
            try_decrypt_whisper_native_curve(&make_snap2(), reply2.serialized(), &mut fast_rng)
                .unwrap();
        let ref2 = decrypt_whisper(make_snap2(), &addr_b, reply2.serialized())
            .await
            .unwrap();
        assert_eq!(fast2.plaintext.as_ref(), ref2.plaintext.as_ref());
        assert_eq!(
            fast2.changes.session.as_deref(),
            ref2.changes.session.as_deref()
        );
    }
}
