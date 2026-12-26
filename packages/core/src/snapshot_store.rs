//! In-memory store served from a caller-provided snapshot.
//!
//! The callback-based `JsStorageAdapter` calls back into JS several times per
//! Signal operation. That re-entrancy is what forces the JS side to predict
//! which records an operation will touch (so it can lock them up front), and it
//! lets a nested JS scope acquire locks in an order that inverts against
//! another scope's — the two failure modes we hit in production.
//!
//! Here the caller hands over everything the operation can need, the protocol
//! runs entirely in memory, and the mutations come back as an explicit
//! changeset. One read, one write, no callbacks in between.
//!
//! State lives behind `Rc<RefCell<_>>` so the store can be cloned into the
//! several `&mut dyn` slots `message_encrypt`/`message_decrypt_*` expect while
//! every handle still refers to the same snapshot.

use async_trait::async_trait;
use std::cell::RefCell;
use std::rc::Rc;

use wacore_libsignal::protocol::error::{Result as SignalResult, SignalProtocolError};
use wacore_libsignal::protocol::{
    Direction, IdentityChange, IdentityKey, IdentityKeyPair, IdentityKeyStore, PreKeyId,
    PreKeyRecord, PreKeyStore, ProtocolAddress, SessionCheckoutKey, SessionRecord, SessionStore,
    SignedPreKeyId, SignedPreKeyRecord, SignedPreKeyStore,
};

/// What the operation changed. An absent field means the record was untouched,
/// so the caller must leave it alone rather than write a stale copy back.
#[derive(Default, Clone)]
pub struct SnapshotChanges {
    pub session: Option<Vec<u8>>,
    /// The peer's identity was replaced, so the session built on the old key is
    /// void: delete the row instead of writing `session`.
    pub session_cleared: bool,
    pub identity: Option<Vec<u8>>,
    pub removed_pre_key: Option<u32>,
}

struct Inner {
    identity_key_pair: IdentityKeyPair,
    registration_id: u32,
    session: Option<SessionRecord>,
    peer_identity: Option<Vec<u8>>,
    // One header selects at most one key of each kind. Usually each list
    // contains just that key, and each is looked up only once.
    pre_keys: Vec<(u32, PreKeyRecord)>,
    signed_pre_keys: Vec<(u32, SignedPreKeyRecord)>,
    changes: SnapshotChanges,
    project_legacy_session: bool,
    session_needs_projection: bool,
}

#[derive(Clone)]
pub struct SnapshotStore {
    inner: Rc<RefCell<Inner>>,
}

impl SnapshotStore {
    pub fn new(identity_key_pair: IdentityKeyPair, registration_id: u32) -> Self {
        Self::with_key_capacity(identity_key_pair, registration_id, 0, 0)
    }

    pub(crate) fn with_key_capacity(
        identity_key_pair: IdentityKeyPair,
        registration_id: u32,
        pre_keys: usize,
        signed_pre_keys: usize,
    ) -> Self {
        Self {
            inner: Rc::new(RefCell::new(Inner {
                identity_key_pair,
                registration_id,
                session: None,
                peer_identity: None,
                pre_keys: Vec::with_capacity(pre_keys),
                signed_pre_keys: Vec::with_capacity(signed_pre_keys),
                changes: SnapshotChanges::default(),
                project_legacy_session: false,
                session_needs_projection: false,
            })),
        }
    }

    pub fn with_session(&self, record: SessionRecord) {
        self.inner.borrow_mut().session = Some(crate::counter_lease::waive_session(record));
    }

    pub(crate) fn project_legacy_session(&self, enabled: bool) {
        self.inner.borrow_mut().project_legacy_session = enabled;
    }

    pub(crate) fn take_session_to_project(&self) -> Option<SessionRecord> {
        let mut inner = self.inner.borrow_mut();
        if std::mem::take(&mut inner.session_needs_projection) {
            return inner.session.take();
        }
        None
    }

    pub fn with_peer_identity_bytes(&self, identity: Vec<u8>) {
        self.inner.borrow_mut().peer_identity = Some(identity);
    }

    pub fn with_pre_key(&self, id: u32, record: PreKeyRecord) {
        self.inner.borrow_mut().pre_keys.push((id, record));
    }

    pub fn with_signed_pre_key(&self, id: u32, record: SignedPreKeyRecord) {
        self.inner.borrow_mut().signed_pre_keys.push((id, record));
    }

    pub fn take_changes(&self) -> SnapshotChanges {
        std::mem::take(&mut self.inner.borrow_mut().changes)
    }
}

#[async_trait(?Send)]
impl SessionStore for SnapshotStore {
    async fn load_session(
        &self,
        _address: &ProtocolAddress,
    ) -> SignalResult<Option<SessionRecord>> {
        Ok(self.inner.borrow().session.clone())
    }

    fn try_load_session_for_update(
        &self,
        _address: &ProtocolAddress,
    ) -> Option<SignalResult<(Option<SessionRecord>, Option<SessionCheckoutKey>)>> {
        // This snapshot is consumed by one operation. The caller still owns
        // the durable session and applies a changeset only on success.
        Some(Ok((self.inner.borrow_mut().session.take(), None)))
    }

    async fn has_session(&self, _address: &ProtocolAddress) -> SignalResult<bool> {
        Ok(self.inner.borrow().session.is_some())
    }

    async fn store_session(
        &mut self,
        _address: &ProtocolAddress,
        record: SessionRecord,
    ) -> SignalResult<()> {
        // A record the protocol built for itself never passed `with_session`,
        // so this is the only place that sees it before it is serialized.
        let record = crate::counter_lease::waive_session(record);
        let mut inner = self.inner.borrow_mut();
        if inner.project_legacy_session {
            inner.session_needs_projection = true;
        } else {
            inner.changes.session = Some(record.serialize()?);
        }
        inner.changes.session_cleared = false;
        inner.session = Some(record);
        Ok(())
    }
}

#[async_trait(?Send)]
impl IdentityKeyStore for SnapshotStore {
    async fn get_identity_key_pair(&self) -> SignalResult<IdentityKeyPair> {
        Ok(self.inner.borrow().identity_key_pair.clone())
    }

    async fn get_local_registration_id(&self) -> SignalResult<u32> {
        Ok(self.inner.borrow().registration_id)
    }

    async fn save_identity(
        &mut self,
        _address: &ProtocolAddress,
        identity: &IdentityKey,
    ) -> SignalResult<IdentityChange> {
        let bytes = identity.serialize();
        let mut inner = self.inner.borrow_mut();

        if inner.peer_identity.as_deref() == Some(bytes.as_slice()) {
            return Ok(IdentityChange::NewOrUnchanged);
        }

        let replaced = inner.peer_identity.replace(bytes.to_vec()).is_some();
        inner.changes.identity = Some(bytes.to_vec());
        if replaced {
            // Trust on first use, but a replaced key voids the old session.
            inner.session = None;
            inner.changes.session = None;
            inner.session_needs_projection = false;
            inner.changes.session_cleared = true;
            return Ok(IdentityChange::ReplacedExisting);
        }

        Ok(IdentityChange::NewOrUnchanged)
    }

    async fn is_trusted_identity(
        &self,
        _address: &ProtocolAddress,
        _identity: &IdentityKey,
        _direction: Direction,
    ) -> SignalResult<bool> {
        // TOFU, matching the JS storage and WhatsApp Web.
        Ok(true)
    }

    async fn get_identity(&self, _address: &ProtocolAddress) -> SignalResult<Option<IdentityKey>> {
        let inner = self.inner.borrow();
        match &inner.peer_identity {
            Some(bytes) => Ok(Some(IdentityKey::decode(bytes)?)),
            None => Ok(None),
        }
    }
}

// Like inserting into the previous map, the last entry for an id wins.
fn lookup_key<T: Clone>(keys: &[(u32, T)], id: u32) -> Option<T> {
    keys.iter()
        .rfind(|(key, _)| *key == id)
        .map(|(_, record)| record.clone())
}

#[async_trait(?Send)]
impl PreKeyStore for SnapshotStore {
    async fn get_pre_key(&self, prekey_id: PreKeyId) -> SignalResult<PreKeyRecord> {
        lookup_key(&self.inner.borrow().pre_keys, prekey_id.into())
            .ok_or(SignalProtocolError::InvalidPreKeyId)
    }

    async fn save_pre_key(
        &mut self,
        _prekey_id: PreKeyId,
        _record: &PreKeyRecord,
    ) -> SignalResult<()> {
        // The changeset has no slot for a written pre-key, because the core only
        // calls this from its own tests. Storing it in the snapshot would drop
        // the write silently when the operation returns, so refuse instead: if
        // the core ever starts using it, this fails loudly rather than losing a
        // key the caller was never told to persist.
        Err(SignalProtocolError::InvalidState(
            "save_pre_key",
            "the snapshot store cannot report a written pre-key".to_owned(),
        ))
    }

    async fn remove_pre_key(&mut self, prekey_id: PreKeyId) -> SignalResult<()> {
        let id = u32::from(prekey_id);
        let mut inner = self.inner.borrow_mut();
        inner.pre_keys.retain(|(key, _)| *key != id);
        // Reported, not applied: the caller deletes it alongside the session
        // write so a crash cannot strip the pre-key while the session is still
        // volatile (see the core's `consumed_prekey_id` note).
        inner.changes.removed_pre_key = Some(id);
        Ok(())
    }
}

#[async_trait(?Send)]
impl SignedPreKeyStore for SnapshotStore {
    async fn get_signed_pre_key(&self, id: SignedPreKeyId) -> SignalResult<SignedPreKeyRecord> {
        lookup_key(&self.inner.borrow().signed_pre_keys, id.into())
            .ok_or(SignalProtocolError::InvalidSignedPreKeyId)
    }

    async fn save_signed_pre_key(
        &mut self,
        _id: SignedPreKeyId,
        _record: &SignedPreKeyRecord,
    ) -> SignalResult<()> {
        // Same reasoning as save_pre_key above.
        Err(SignalProtocolError::InvalidState(
            "save_signed_pre_key",
            "the snapshot store cannot report a written signed pre-key".to_owned(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Alias `#[test]` -> wasm_bindgen_test so these run on wasm32 via
    // `wasm-pack test --node` (the crate has no native test target).
    use wasm_bindgen_test::wasm_bindgen_test as test;

    use wacore_libsignal::protocol::{IdentityKeyPair, KeyPair};

    fn store() -> SnapshotStore {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        SnapshotStore::new(IdentityKeyPair::generate(&mut rng), 42)
    }

    fn some_identity() -> IdentityKey {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        IdentityKey::new(KeyPair::generate(&mut rng).public_key)
    }

    fn address() -> ProtocolAddress {
        ProtocolAddress::new("alice", 1u32.into())
    }

    #[test]
    async fn reports_nothing_when_the_operation_touched_nothing() {
        let changes = store().take_changes();

        assert!(changes.session.is_none());
        assert!(changes.identity.is_none());
        assert!(changes.removed_pre_key.is_none());
        assert!(!changes.session_cleared);
    }

    #[test]
    async fn reports_a_first_identity() {
        let mut store = store();
        let identity = some_identity();

        let change = store.save_identity(&address(), &identity).await.unwrap();

        assert!(matches!(change, IdentityChange::NewOrUnchanged));
        assert_eq!(
            store.take_changes().identity.as_deref(),
            Some(identity.serialize().as_ref())
        );
    }

    #[test]
    async fn stays_silent_when_the_identity_is_unchanged() {
        let mut store = store();
        let identity = some_identity();

        store.save_identity(&address(), &identity).await.unwrap();
        store.take_changes();
        // The core reasserts trust on every operation; repeating the same key
        // must not make the caller rewrite the row.
        let change = store.save_identity(&address(), &identity).await.unwrap();

        assert!(matches!(change, IdentityChange::NewOrUnchanged));
        assert!(store.take_changes().identity.is_none());
    }

    #[test]
    async fn voids_the_session_when_the_identity_is_replaced() {
        let mut store = store();
        store
            .save_identity(&address(), &some_identity())
            .await
            .unwrap();
        store.take_changes();

        let replacement = some_identity();
        let change = store.save_identity(&address(), &replacement).await.unwrap();

        assert!(matches!(change, IdentityChange::ReplacedExisting));
        let changes = store.take_changes();
        assert!(changes.session_cleared);
        // The caller must delete the row, not write a session built on the old key.
        assert!(changes.session.is_none());
        assert_eq!(
            changes.identity.as_deref(),
            Some(replacement.serialize().as_ref())
        );
    }

    #[test]
    async fn a_duplicate_id_replaces_the_key_and_removal_leaves_no_older_copy() {
        let mut store = store();
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let mut key = |id| PreKeyRecord::new(PreKeyId::from(id), &KeyPair::generate(&mut rng));
        let replacement = key(7u32);
        store.with_pre_key(7, key(7));
        store.with_pre_key(7, replacement.clone());
        store.with_pre_key(8, key(8));

        let id = PreKeyId::from(7u32);
        let selected = store.get_pre_key(id).await.unwrap();
        assert_eq!(
            selected.public_key().unwrap(),
            replacement.public_key().unwrap()
        );
        store.remove_pre_key(id).await.unwrap();
        assert!(store.get_pre_key(id).await.is_err());
        assert!(store.get_pre_key(PreKeyId::from(8u32)).await.is_ok());
    }

    #[test]
    async fn reports_a_removed_pre_key_without_applying_it() {
        let mut store = store();

        store.remove_pre_key(PreKeyId::from(7u32)).await.unwrap();

        assert_eq!(store.take_changes().removed_pre_key, Some(7));
    }

    #[test]
    async fn refuses_writes_it_cannot_report() {
        let mut store = store();
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let record = PreKeyRecord::new(PreKeyId::from(1u32), &KeyPair::generate(&mut rng));

        // Accepting these silently would drop the write when the operation
        // returns, since the changeset has nowhere to carry it.
        assert!(
            store
                .save_pre_key(PreKeyId::from(1u32), &record)
                .await
                .is_err()
        );
    }

    #[test]
    async fn take_changes_drains() {
        let mut store = store();
        store.remove_pre_key(PreKeyId::from(3u32)).await.unwrap();

        assert!(store.take_changes().removed_pre_key.is_some());
        assert!(store.take_changes().removed_pre_key.is_none());
    }
}
