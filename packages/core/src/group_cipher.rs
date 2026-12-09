use bytes::Bytes;
use js_sys::Uint8Array;
use rand::rngs::StdRng;
use wasm_bindgen::prelude::*;

use crate::group_types::SenderKeyDistributionMessage;
use crate::node_crypto::payload_provider;
use crate::protocol_address::ProtocolAddress;
use crate::sender_key_name::SenderKeyName;
use crate::storage_adapter::{JsStorageAdapter, SignalStorage};
use wacore_libsignal::protocol::{
    SignalProtocolError, create_sender_key_distribution_message,
    group_decrypt_shared_with_provider, group_encrypt_serialized_with_provider,
    process_sender_key_distribution_message,
};

fn map_err(error: SignalProtocolError) -> JsValue {
    match error {
        SignalProtocolError::FfiBindingError(message) => JsValue::from_str(&message),
        SignalProtocolError::NoSenderKeyState(_) => JsValue::from_str("no sender key record"),
        error => JsValue::from_str(&error.to_string()),
    }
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

    pub async fn encrypt(&mut self, plaintext: &[u8]) -> Result<Uint8Array, JsValue> {
        let sender_key_message = group_encrypt_serialized_with_provider(
            payload_provider(plaintext.len()),
            &mut self.storage_adapter,
            &self.sender_key_name.0,
            plaintext,
            &mut rand::make_rng::<StdRng>(),
        )
        .await
        .map_err(map_err)?;

        Ok(Uint8Array::from(sender_key_message.serialized()))
    }

    #[wasm_bindgen(js_name = decrypt)]
    pub async fn decrypt_wasm(&mut self, ciphertext: Vec<u8>) -> Result<Uint8Array, JsValue> {
        self.decrypt_shared(Bytes::from(ciphertext)).await
    }
}

impl GroupCipher {
    pub async fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Uint8Array, JsValue> {
        self.decrypt_shared(Bytes::copy_from_slice(ciphertext))
            .await
    }

    async fn decrypt_shared(&mut self, ciphertext: Bytes) -> Result<Uint8Array, JsValue> {
        let plaintext = group_decrypt_shared_with_provider(
            payload_provider(ciphertext.len()),
            ciphertext,
            &mut self.storage_adapter,
            &self.sender_key_name.0,
        )
        .await
        .map_err(map_err)?;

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
    pub async fn process(
        &mut self,
        sender_key_name: &SenderKeyName,
        skdm: &SenderKeyDistributionMessage,
    ) -> Result<(), JsValue> {
        process_sender_key_distribution_message(
            &sender_key_name.0,
            &skdm.0,
            &mut self.storage_adapter,
        )
        .await
        .map_err(map_err)
    }

    pub async fn create(
        &mut self,
        sender_key_name: &SenderKeyName,
    ) -> Result<SenderKeyDistributionMessage, JsValue> {
        let core_skdm = create_sender_key_distribution_message(
            &sender_key_name.0,
            &mut self.storage_adapter,
            &mut rand::make_rng::<StdRng>(),
        )
        .await
        .map_err(map_err)?;

        Ok(SenderKeyDistributionMessage(core_skdm))
    }
}
