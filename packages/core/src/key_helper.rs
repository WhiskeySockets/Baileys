use js_sys::{TypeError, Uint8Array};
use rand::{Rng, rngs::StdRng};
use serde::Serialize;
use tsify::Tsify;
use wacore_libsignal::core::{KeyPair as CoreKeyPair, PrivateKey as CorePrivateKey};
use wasm_bindgen::prelude::*;

pub use crate::curve::KeyPair;
use crate::js_input;

const PRIVATE_KEY_LENGTH: usize = 32;

#[derive(Debug, Clone, Serialize, Tsify)]
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct SignedPreKey {
    pub key_id: u32,
    pub key_pair: KeyPair,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub signature: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Tsify)]
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct PreKey {
    pub key_id: u32,
    pub key_pair: KeyPair,
}

fn map_err(err: impl std::fmt::Display) -> JsValue {
    TypeError::new(&err.to_string()).into()
}

fn rng() -> impl rand::CryptoRng {
    rand::make_rng::<StdRng>()
}

fn core_key_pair_to_key_pair(pair: CoreKeyPair) -> KeyPair {
    KeyPair {
        pub_key: pair.public_key.serialize().to_vec(),
        priv_key: pair.private_key.serialize().to_vec(),
    }
}

#[wasm_bindgen(js_name = generateIdentityKeyPair)]
pub fn generate_identity_key_pair() -> KeyPair {
    crate::curve::generate_key_pair()
}

#[wasm_bindgen(js_name = generateRegistrationId)]
pub fn generate_registration_id() -> u32 {
    let mut bytes = [0u8; 2];
    rng().fill_bytes(&mut bytes);
    (u16::from_le_bytes(bytes) & 0x3FFF) as u32
}

#[wasm_bindgen(js_name = generateSignedPreKey)]
pub fn generate_signed_pre_key(
    #[wasm_bindgen(unchecked_param_type = "KeyPair")] identity_key_pair: JsValue,
    signed_key_id: u32,
) -> Result<SignedPreKey, JsValue> {
    let identity_key_pair: KeyPair = js_input::read("identityKeyPair", identity_key_pair)?;
    if identity_key_pair.priv_key.len() != PRIVATE_KEY_LENGTH {
        return Err(TypeError::new("identityKeyPair.privKey must be 32 bytes").into());
    }

    let identity_private_key =
        CorePrivateKey::deserialize(&identity_key_pair.priv_key).map_err(map_err)?;

    let mut rng = rng();
    let pre_key_pair = CoreKeyPair::generate(&mut rng);
    let pre_key_public_bytes = pre_key_pair.public_key.serialize();

    let signature = identity_private_key
        .calculate_signature(&pre_key_public_bytes, &mut rng)
        .map_err(map_err)?;

    Ok(SignedPreKey {
        key_id: signed_key_id,
        key_pair: core_key_pair_to_key_pair(pre_key_pair),
        signature: signature.to_vec(),
    })
}

#[wasm_bindgen(js_name = generatePreKey)]
pub fn generate_pre_key(key_id: u32) -> PreKey {
    PreKey {
        key_id,
        key_pair: core_key_pair_to_key_pair(CoreKeyPair::generate(&mut rng())),
    }
}

#[wasm_bindgen(js_name = _serializeIdentityKeyPair)]
pub fn _serialize_identity_key_pair(
    #[wasm_bindgen(unchecked_param_type = "KeyPair")] key_pair: JsValue,
) -> Result<Uint8Array, JsValue> {
    let key_pair: KeyPair = js_input::read("keyPair", key_pair)?;
    let pub_key_tag = (1 << 3) | 2;
    let priv_key_tag = (2 << 3) | 2;

    // Pre-allocate: 1 tag + 1 len + pub_key + 1 tag + 1 len + priv_key
    let capacity = 2 + key_pair.pub_key.len() + 2 + key_pair.priv_key.len();
    let mut buffer = Vec::with_capacity(capacity);

    buffer.push(pub_key_tag);
    buffer.push(key_pair.pub_key.len() as u8);
    buffer.extend_from_slice(&key_pair.pub_key);
    buffer.push(priv_key_tag);
    buffer.push(key_pair.priv_key.len() as u8);
    buffer.extend_from_slice(&key_pair.priv_key);

    Ok(Uint8Array::from(buffer.as_slice()))
}
