//! Only empty snapshots use the provider-aware Signal engine. The protocol
//! adapter still owns session matching, archives and replay handling.
//!
//! The upstream protocol fixes the initiator's curve provider and only
//! exposes a symmetric provider for receive. Keep these conversions in
//! sync with protocol/operations.rs until a curve hook is available.
use crate::{
    node_curve::{NodeCurve, SessionRandom},
    snapshot_api::receive_error,
    snapshot_store::SnapshotStore,
};
use rand::rngs::StdRng;
use wacore_libsignal::engine::{self, Engine};
use wacore_libsignal::protocol::{
    CiphertextMessageType, Direction, GenericSignedPreKey, IdentityKey, IdentityKeyStore, KeyPair,
    PreKeyBundle, PreKeySignalMessage, PreKeyStore, ProtocolAddress, SessionRecord, SessionStore,
    SignedPreKeyStore,
    error::{Result, SignalProtocolError},
    is_trusted_identity,
};
use zeroize::Zeroizing;

pub(super) fn enabled(snapshot: &crate::snapshot_api::SignalSnapshot) -> bool {
    // Importing ephemeral private keys costs more than it saves on Node.
    // Existing or archived rows must always go through protocol matching.
    snapshot.session.is_none()
        && snapshot.legacy_session.is_none()
        && js_sys::Reflect::has(&js_sys::global(), &"Bun".into()).unwrap_or(false)
}

async fn local_identity(store: &SnapshotStore) -> Result<engine::KeyPair> {
    let pair = store.get_identity_key_pair().await?;
    Ok(engine::KeyPair {
        private: *pair.private_key().serialize(),
        public: *pair.public_key().public_key_bytes(),
    })
}

async fn check_identity(
    store: &SnapshotStore,
    address: &ProtocolAddress,
    identity: &IdentityKey,
    direction: Direction,
) -> Result<()> {
    if !is_trusted_identity(store, address, identity, direction).await? {
        return Err(SignalProtocolError::UntrustedIdentity(
            address.clone().into(),
        ));
    }
    Ok(())
}

async fn save(
    store: &mut SnapshotStore,
    address: &ProtocolAddress,
    identity: &IdentityKey,
    record: &engine::SessionRecord,
) -> Result<()> {
    // The protocol record exposes the engine codec as its public boundary.
    // Keep the normal lease waiver and legacy projection in SnapshotStore.
    let bytes = Zeroizing::new(engine::codec::encode_session_record(record));
    let session = SessionRecord::deserialize(&bytes)?;
    store.save_identity(address, identity).await?;
    store.store_session(address, session).await
}

pub(super) async fn open(
    store: &mut SnapshotStore,
    address: &ProtocolAddress,
    bundle: &PreKeyBundle,
    rng: &mut StdRng,
) -> Result<()> {
    let identity = bundle.identity_key()?;
    check_identity(store, address, identity, Direction::Sending).await?;
    let mut random = SessionRandom(rng);
    let crypto = NodeCurve::new(0);
    let mut engine = Engine::new(&crypto, &mut random);
    let params = engine::InitiatorParameters {
        local_identity: local_identity(store).await?,
        local_registration: store.get_local_registration_id().await?,
        remote_identity: *identity.public_key().public_key_bytes(),
        remote_registration: bundle.registration_id()?,
        remote_signed_pre_key: *bundle.signed_pre_key_public()?.public_key_bytes(),
        remote_signed_pre_key_id: bundle.signed_pre_key_id()?.into(),
        remote_signed_pre_key_signature: bundle
            .signed_pre_key_signature()?
            .try_into()
            .map_err(|_| SignalProtocolError::SignatureValidationFailed)?,
        remote_one_time_pre_key: bundle
            .pre_key_id()?
            .zip(bundle.pre_key_public()?)
            .map(|(id, key)| (id.into(), *key.public_key_bytes())),
        base_key: engine.generate_key_pair()?,
    };
    let state = engine
        .initialize_initiator(&params)
        .map_err(|error| match error {
            engine::Error::Authentication => SignalProtocolError::SignatureValidationFailed,
            other => other.into(),
        })?;
    let mut record = engine::SessionRecord::default();
    record.install(state);
    save(store, address, identity, &record).await
}

fn raw(pair: KeyPair) -> engine::KeyPair {
    engine::KeyPair {
        public: *pair.public_key.public_key_bytes(),
        private: *pair.private_key.serialize(),
    }
}

pub(super) async fn receive(
    store: &mut SnapshotStore,
    address: &ProtocolAddress,
    message: &PreKeySignalMessage,
    rng: &mut StdRng,
) -> Result<Vec<u8>> {
    let signed = store
        .get_signed_pre_key(message.signed_pre_key_id())
        .await?;
    let one_time = match message.pre_key_id() {
        Some(id) => Some(raw(store.get_pre_key(id).await?.key_pair()?)),
        None => None,
    };
    let params = engine::ResponderParameters {
        local_identity: local_identity(store).await?,
        local_registration: store.get_local_registration_id().await?,
        local_signed_pre_key: raw(signed.key_pair()?),
        local_one_time_pre_key: one_time,
        remote_identity: *message.identity_key().public_key().public_key_bytes(),
        remote_base_key: *message.base_key().public_key_bytes(),
        remote_registration: message.registration_id(),
    };
    let mut record = engine::SessionRecord::default();
    let crypto = NodeCurve::new(message.message().body().len());
    let plaintext = Engine::new(&crypto, &mut SessionRandom(rng))
        .decrypt_pre_key(&mut record, message.serialized(), &params)
        .map_err(|error| {
            receive_error(
                error,
                CiphertextMessageType::PreKey,
                message.message().counter(),
            )
        })?;
    check_identity(store, address, message.identity_key(), Direction::Receiving).await?;
    save(store, address, message.identity_key(), &record).await?;
    Ok(plaintext)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{Rng, SeedableRng};
    use wacore_libsignal::protocol::{
        CiphertextMessage, IdentityKeyPair, PreKeyRecord, SignedPreKeyRecord, Timestamp,
        UsePQRatchet, message_decrypt_prekey, message_decrypt_signal, message_encrypt,
        process_prekey_bundle,
    };
    use wasm_bindgen_test::wasm_bindgen_test as test;

    fn same_writes(reference: &SnapshotStore, actual: &SnapshotStore) {
        let a = reference.take_changes();
        let b = actual.take_changes();
        // Assertions must never format the session contents on failure.
        assert!(a.session.is_some() && a.session == b.session);
        assert!(a.identity == b.identity);
        assert_eq!(a.session_cleared, b.session_cleared);
        assert_eq!(a.removed_pre_key, b.removed_pre_key);
    }

    #[test]
    async fn matches_protocol_on_both_sides_of_a_first_exchange() {
        // Repeatable randomized inputs cover block and payload-provider boundaries.
        let mut cases = StdRng::from_seed([19; 32]);
        for size in [0, 1, 15, 16, 17, 180, 4096, 16384] {
            for one_time in [false, true] {
                let mut body = vec![0; size];
                cases.fill_bytes(&mut body);
                exchange(StdRng::from_rng(&mut cases), one_time, &body).await;
            }
        }
    }

    async fn exchange(mut rng: StdRng, one_time: bool, body: &[u8]) {
        let alice = IdentityKeyPair::generate(&mut rng);
        let bob = IdentityKeyPair::generate(&mut rng);
        let signed = KeyPair::generate(&mut rng);
        let otp = KeyPair::generate(&mut rng);
        let signature = bob
            .private_key()
            .calculate_signature(&signed.public_key.serialize(), &mut rng)
            .unwrap();
        let address = ProtocolAddress::new("peer", 1u32.into());
        let bundle = |signature| {
            PreKeyBundle::new(
                7,
                address.device_id(),
                one_time.then_some((9u32.into(), otp.public_key)),
                5u32.into(),
                signed.public_key,
                signature,
                *bob.identity_key(),
            )
            .unwrap()
        };
        let reference = SnapshotStore::new(alice.clone(), 11);
        let mut actual = SnapshotStore::new(alice, 11);
        let mut seed = [0; 32];
        rng.fill_bytes(&mut seed);
        let mut rng = StdRng::from_seed(seed);
        let mut reference_rng = StdRng::from_seed(seed);
        if body.is_empty() {
            let mut invalid = signature;
            invalid[0] ^= 1;
            let bad = bundle(invalid);
            let expected = process_prekey_bundle(
                &address,
                &mut reference.clone(),
                &mut reference.clone(),
                &bad,
                &mut reference_rng,
                UsePQRatchet::No,
            )
            .await;
            assert!(matches!(
                expected,
                Err(SignalProtocolError::SignatureValidationFailed)
            ));
            assert!(matches!(
                open(&mut actual, &address, &bad, &mut rng).await,
                Err(SignalProtocolError::SignatureValidationFailed)
            ));
            for store in [&reference, &actual] {
                let writes = store.take_changes();
                assert!(writes.session.is_none() && writes.identity.is_none());
            }
        }
        let bundle = bundle(signature);
        process_prekey_bundle(
            &address,
            &mut reference.clone(),
            &mut reference.clone(),
            &bundle,
            &mut reference_rng,
            UsePQRatchet::No,
        )
        .await
        .unwrap();
        open(&mut actual, &address, &bundle, &mut rng)
            .await
            .unwrap();
        same_writes(&reference, &actual);
        let a = message_encrypt(
            body,
            &address,
            &mut reference.clone(),
            &mut reference.clone(),
        )
        .await
        .unwrap();
        let b = message_encrypt(body, &address, &mut actual.clone(), &mut actual.clone())
            .await
            .unwrap();
        assert!(a.serialized() == b.serialized());
        same_writes(&reference, &actual);
        let (mut initiator, mut runtime) = (reference, actual);
        let CiphertextMessage::PreKeySignalMessage(message) = a else {
            panic!("expected pkmsg")
        };
        let recipient = || {
            let store = SnapshotStore::new(bob.clone(), 7);
            store.with_signed_pre_key(
                5,
                SignedPreKeyRecord::new(
                    5u32.into(),
                    Timestamp::from_epoch_millis(0),
                    &signed,
                    &signature,
                )
                .unwrap(),
            );
            if one_time {
                store.with_pre_key(9, PreKeyRecord::new(9u32.into(), &otp));
            }
            store
        };
        // A corrupt first frame must leave both stores untouched, including
        // the one-time key. Retry the valid frame against those same stores.
        let mut changed = message.serialized().to_vec();
        let inner = message.message().serialized();
        let start = changed
            .windows(inner.len())
            .position(|v| v == inner)
            .unwrap();
        changed[start + inner.len() - 1] ^= 1;
        let bad = PreKeySignalMessage::try_from(changed.as_slice()).unwrap();
        let reference = recipient();
        let mut actual = recipient();
        let failed = message_decrypt_prekey(
            &bad,
            &address,
            &mut reference.clone(),
            &mut reference.clone(),
            &mut reference.clone(),
            &reference,
            &mut reference_rng,
            UsePQRatchet::No,
        )
        .await;
        assert!(matches!(failed, Err(SignalProtocolError::BadMac(_))));
        assert!(matches!(
            receive(&mut actual, &address, &bad, &mut rng).await,
            Err(SignalProtocolError::BadMac(_))
        ));
        for store in [&reference, &actual] {
            let writes = store.take_changes();
            assert!(writes.session.is_none() && writes.identity.is_none());
            assert!(writes.removed_pre_key.is_none() && !writes.session_cleared);
        }
        let result = message_decrypt_prekey(
            &message,
            &address,
            &mut reference.clone(),
            &mut reference.clone(),
            &mut reference.clone(),
            &reference,
            &mut reference_rng,
            UsePQRatchet::No,
        )
        .await
        .unwrap();
        let plaintext = receive(&mut actual, &address, &message, &mut rng)
            .await
            .unwrap();
        assert!(plaintext == result.plaintext && plaintext == body);
        assert_eq!(message.pre_key_id(), result.consumed_prekey_id);
        same_writes(&reference, &actual);

        let reply = message_encrypt(
            body,
            &address,
            &mut reference.clone(),
            &mut reference.clone(),
        )
        .await
        .unwrap();
        let other = message_encrypt(body, &address, &mut actual.clone(), &mut actual.clone())
            .await
            .unwrap();
        assert!(reply.serialized() == other.serialized());
        same_writes(&reference, &actual);
        let CiphertextMessage::SignalMessage(reply) = reply else {
            panic!("expected a whisper reply")
        };
        let reference = message_decrypt_signal(
            &reply,
            &address,
            &mut initiator.clone(),
            &mut initiator,
            &mut reference_rng,
        )
        .await
        .unwrap();
        let provider = NodeCurve::for_ratchet(
            reply.body().len(),
            *reply.sender_ratchet_key().public_key_bytes(),
        );
        let before = runtime
            .load_session(&address)
            .await
            .unwrap()
            .unwrap()
            .serialize()
            .unwrap();
        let mut row = engine::codec::decode_session_record(&engine::RustCrypto, &before).unwrap();
        row.reservation.waive();
        let opened = Engine::new(&provider, &mut SessionRandom(&mut rng))
            .decrypt(&mut row, reply.serialized())
            .unwrap();
        assert!(opened == reference.plaintext && opened == body);
        save(&mut runtime, &address, bob.identity_key(), &row)
            .await
            .unwrap();
        same_writes(&initiator, &runtime);
    }
}
