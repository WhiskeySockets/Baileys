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

use rand::rngs::StdRng;
use serde::{Deserialize, Serialize};
use tsify::Tsify;
use wasm_bindgen::prelude::*;

use wacore_libsignal::protocol::{
    CiphertextMessageType, IdentityKey, IdentityKeyPair, KeyPair, PreKeyBundle, PreKeyId,
    PreKeyRecord, PreKeySignalMessage, PrivateKey, PublicKey as CorePublicKey, SessionRecord,
    SignalMessage, SignalProtocolError, SignedPreKeyId, SignedPreKeyRecord, Timestamp,
    UsePQRatchet, message_decrypt_prekey_with_provider, message_decrypt_signal_with_provider,
    message_encrypt_serialized_with_provider, process_prekey_bundle,
};

use crate::curve::decode_public_key;
use crate::legacy_session::{
    LegacySessionProjectionV1, LegacySnapshotSession, import_legacy_snapshot,
    project_legacy_session, retained_key_limit,
};
use crate::node_crypto::payload_provider;
use crate::protocol_address::ProtocolAddress;
use crate::snapshot_store::{SnapshotChanges, SnapshotStore};
use bytes::Bytes;

fn err(context: &str, detail: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&format!("{context}: {detail}"))
}

fn signal_error(context: &str, error: SignalProtocolError) -> JsValue {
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
#[tsify(from_wasm_abi)]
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
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct DecryptOutput {
    #[tsify(type = "Uint8Array")]
    pub plaintext: serde_bytes::ByteBuf,
    pub changes: SignalChanges,
}

#[derive(Serialize, Tsify)]
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct EncryptOutput {
    #[tsify(type = "Uint8Array")]
    pub ciphertext: serde_bytes::ByteBuf,
    /// libsignal message type: 3 = prekey message, 2 = whisper message.
    pub message_type: u8,
    pub changes: SignalChanges,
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

#[wasm_bindgen(js_name = decryptWhisperWithSnapshot)]
pub async fn decrypt_whisper_with_snapshot_wasm(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: Vec<u8>,
) -> Result<DecryptOutput, JsValue> {
    decrypt_whisper(snapshot, address, Bytes::from(ciphertext)).await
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

#[wasm_bindgen(js_name = decryptPreKeyWithSnapshot)]
pub async fn decrypt_prekey_with_snapshot_wasm(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    ciphertext: Vec<u8>,
) -> Result<DecryptOutput, JsValue> {
    decrypt_prekey(snapshot, address, Bytes::from(ciphertext)).await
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
    let (store, skipped_key_limit) = build_store(snapshot)?;
    let message = ciphertext
        .try_into()
        .map_err(|e| err("decryptPreKey: invalid message", e))?;

    let mut sessions = store.clone();
    let mut identities = store.clone();
    let mut pre_keys = store.clone();
    let signed_pre_keys = store.clone();

    let result = message_decrypt_prekey_with_provider(
        payload_provider(message.message().body().len()),
        &message,
        &address.0,
        &mut sessions,
        &mut identities,
        &mut pre_keys,
        &signed_pre_keys,
        &mut rand::make_rng::<StdRng>(),
        UsePQRatchet::No,
    )
    .await
    .map_err(|error| match error {
        // Nothing here stores Kyber pre-keys and none are published, so a
        // message naming one cannot open. The core stops even earlier, at the
        // recovery its post-quantum identity change needs from a store, and
        // that text would hide which key is missing.
        SignalProtocolError::InvalidState(..) if message.kyber_pre_key_id().is_some() => {
            SignalProtocolError::InvalidKyberPreKeyId
        }
        error => error,
    })
    .map_err(|e| signal_error("decryptPreKey failed", e))?;

    // The core reports the consumed pre-key instead of deleting it, so the
    // caller can drop it in the same write that makes the session durable. Only
    // overwrite when it names one: the store records the same effect if the
    // core ever removes the key itself, and that must not be dropped here.
    let mut changes = take_changes(&store, skipped_key_limit)?;
    if let Some(id) = result.consumed_prekey_id {
        changes.removed_pre_key_id = Some(u32::from(id));
    }

    Ok(DecryptOutput {
        plaintext: serde_bytes::ByteBuf::from(result.plaintext),
        changes,
    })
}

#[wasm_bindgen(js_name = encryptWithSnapshot)]
pub async fn encrypt_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    plaintext: &[u8],
) -> Result<EncryptOutput, JsValue> {
    let (store, skipped_key_limit) = build_store(snapshot)?;

    let mut sessions = store.clone();
    let mut identities = store.clone();

    let message = message_encrypt_serialized_with_provider(
        payload_provider(plaintext.len()),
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
#[tsify(from_wasm_abi)]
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
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct BundleOutput {
    pub changes: SignalChanges,
}

/// Builds an outgoing session from a peer bundle. Same contract as the rest of
/// this module: nothing is written, everything comes back in `changes`.
#[wasm_bindgen(js_name = processBundleWithSnapshot)]
pub async fn process_bundle_with_snapshot(
    snapshot: SignalSnapshot,
    address: &ProtocolAddress,
    bundle: SnapshotBundle,
) -> Result<BundleOutput, JsValue> {
    let (store, skipped_key_limit) = build_store(snapshot)?;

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

    let mut sessions = store.clone();
    let mut identities = store.clone();

    process_prekey_bundle(
        &address.0,
        &mut sessions,
        &mut identities,
        &core_bundle,
        &mut rand::make_rng::<StdRng>(),
        UsePQRatchet::No,
    )
    .await
    .map_err(|e| err("processBundle failed", format!("{e:?}")))?;

    Ok(BundleOutput {
        changes: take_changes(&store, skipped_key_limit)?,
    })
}
