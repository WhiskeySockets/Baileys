use async_trait::async_trait;
use bytes::Bytes;
use js_sys::Uint8Array;
use rand::rngs::StdRng;
use std::future::Future;
use wasm_bindgen::prelude::*;

use crate::group_types::SenderKeyDistributionMessage;
use crate::node_crypto::{encryption_provider, payload_provider};
use crate::protocol_address::ProtocolAddress;
use crate::sender_key_name::SenderKeyName;
use crate::snapshot_api;
use crate::storage_adapter::{JsStorageAdapter, SignalStorage};
use wacore_libsignal::protocol::{
    SenderKeyRecord, SenderKeyStore, SignalProtocolError, create_sender_key_distribution_message,
    group_decrypt_shared_with_provider, group_encrypt_serialized_with_provider,
    process_sender_key_distribution_message,
};
use wacore_libsignal::store::sender_key_name::SenderKeyName as CoreSenderKeyName;

// Distribution and encryption share one locked sender record. Do not project
// intermediate state through JS, especially a newly generated signing key.
struct PendingSenderKey(SenderKeyRecord);

#[async_trait(?Send)]
impl SenderKeyStore for PendingSenderKey {
    async fn load_sender_key(
        &self,
        _: &CoreSenderKeyName,
    ) -> Result<Option<SenderKeyRecord>, SignalProtocolError> {
        Ok(Some(self.0.clone()))
    }

    async fn store_sender_key(
        &mut self,
        _: &CoreSenderKeyName,
        record: SenderKeyRecord,
    ) -> Result<(), SignalProtocolError> {
        self.0 = crate::counter_lease::waive_sender_key(record)?;
        Ok(())
    }
}

fn map_err(error: SignalProtocolError) -> JsValue {
    match error {
        SignalProtocolError::FfiBindingError(message) => JsValue::from_str(&message),
        SignalProtocolError::NoSenderKeyState(_) => JsValue::from_str("no sender key record"),
        error => JsValue::from_str(&error.to_string()),
    }
}

/// The storage answers from memory: `ts/sender-keys.ts` awaits the host's store
/// around these calls, so none of them runs in a later turn, where a failure
/// would have no caller to reach.
fn complete<T>(
    operation: impl Future<Output = Result<T, SignalProtocolError>>,
) -> Result<T, JsValue> {
    snapshot_api::complete(operation, || {
        SignalProtocolError::InvalidState("sender_key", "the storage must be synchronous".into())
    })
    .map_err(map_err)
}

#[wasm_bindgen(js_name = GroupCipher)]
pub struct GroupCipher {
    storage_adapter: JsStorageAdapter,
    sender_key_name: SenderKeyName,
}

#[wasm_bindgen(js_class = GroupCipher)]
impl GroupCipher {
    #[wasm_bindgen(constructor)]
    pub fn new(storage: SignalStorage, group_id: String, sender: &ProtocolAddress) -> Self {
        Self {
            storage_adapter: JsStorageAdapter::new(storage),
            sender_key_name: SenderKeyName::new(group_id, sender),
        }
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Uint8Array, JsValue> {
        let sender_key_message = complete(group_encrypt_serialized_with_provider(
            encryption_provider(plaintext.len()),
            &mut self.storage_adapter,
            &self.sender_key_name.0,
            plaintext,
            &mut rand::make_rng::<StdRng>(),
        ))?;

        Ok(Uint8Array::from(sender_key_message.serialized()))
    }

    #[wasm_bindgen(js_name = encryptWithDistribution, unchecked_return_type = "[Uint8Array, Uint8Array]")]
    pub fn encrypt_with_distribution(
        &mut self,
        plaintext: &[u8],
    ) -> Result<js_sys::Array, JsValue> {
        let name = &self.sender_key_name.0;
        let mut pending = PendingSenderKey(
            complete(self.storage_adapter.load_sender_key(name))?.unwrap_or_default(),
        );
        let distribution = complete(create_sender_key_distribution_message(
            name,
            &mut pending,
            &mut rand::make_rng::<StdRng>(),
        ))?;
        let message = complete(group_encrypt_serialized_with_provider(
            encryption_provider(plaintext.len()),
            &mut pending,
            name,
            plaintext,
            &mut rand::make_rng::<StdRng>(),
        ))?;
        complete(self.storage_adapter.store_sender_key(name, pending.0))?;
        Ok(js_sys::Array::of2(
            &Uint8Array::from(message.serialized()),
            &Uint8Array::from(distribution.serialized()),
        ))
    }

    pub fn decrypt(&mut self, ciphertext: Vec<u8>) -> Result<Uint8Array, JsValue> {
        let plaintext = complete(group_decrypt_shared_with_provider(
            payload_provider(ciphertext.len()),
            Bytes::from(ciphertext),
            &mut self.storage_adapter,
            &self.sender_key_name.0,
        ))?;

        Ok(Uint8Array::from(plaintext.as_slice()))
    }
}

#[wasm_bindgen(js_name = GroupSessionBuilder)]
pub struct GroupSessionBuilder {
    storage_adapter: JsStorageAdapter,
}

#[wasm_bindgen(js_class = GroupSessionBuilder)]
impl GroupSessionBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(storage: SignalStorage) -> Self {
        Self {
            storage_adapter: JsStorageAdapter::new(storage),
        }
    }

    #[wasm_bindgen(js_name = process)]
    pub fn process(
        &mut self,
        sender_key_name: &SenderKeyName,
        skdm: &SenderKeyDistributionMessage,
    ) -> Result<(), JsValue> {
        complete(process_sender_key_distribution_message(
            &sender_key_name.0,
            &skdm.0,
            &mut self.storage_adapter,
        ))
    }

    pub fn create(
        &mut self,
        sender_key_name: &SenderKeyName,
    ) -> Result<SenderKeyDistributionMessage, JsValue> {
        let core_skdm = complete(create_sender_key_distribution_message(
            &sender_key_name.0,
            &mut self.storage_adapter,
            &mut rand::make_rng::<StdRng>(),
        ))?;

        Ok(SenderKeyDistributionMessage(core_skdm))
    }
}
