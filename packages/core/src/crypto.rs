use hkdf::Hkdf;
use js_sys::Uint8Array;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tsify::Tsify;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = md5)]
pub fn md5_hash(buffer: &[u8]) -> Uint8Array {
    let mut hasher = Md5::new();
    hasher.update(buffer);
    let result = hasher.finalize();
    let arr = Uint8Array::new_with_length(16);
    arr.copy_from(&result);
    arr
}

#[derive(Debug, Clone, Serialize, Deserialize, Tsify, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HkdfInfo {
    #[tsify(type = "Uint8Array | undefined")]
    #[serde(with = "serde_bytes")]
    pub salt: Option<Vec<u8>>,
    pub info: Option<String>,
}

#[wasm_bindgen(js_name = hkdf)]
pub fn hkdf_wasm(
    buffer: &[u8],
    expanded_length: usize,
    #[wasm_bindgen(unchecked_param_type = "HkdfInfo")] info: JsValue,
) -> Result<Uint8Array, JsValue> {
    hkdf(
        buffer,
        expanded_length,
        crate::js_input::read("info", info)?,
    )
}

pub fn hkdf(buffer: &[u8], expanded_length: usize, info: HkdfInfo) -> Result<Uint8Array, JsValue> {
    // HKDF-SHA256 (RFC 5869) can derive at most 255 * HashLen bytes. Reject oversize
    // requests up front so a bogus length can't trigger a huge allocation before
    // `expand` would itself fail with InvalidLength.
    const MAX_HKDF_OUTPUT: usize = 255 * 32;
    if expanded_length > MAX_HKDF_OUTPUT {
        return Err(JsValue::from_str(&format!(
            "HKDF expanded_length {} exceeds maximum {}",
            expanded_length, MAX_HKDF_OUTPUT
        )));
    }

    let salt_bytes = info.salt.as_deref();
    let info_bytes = info.info.as_deref().map(|s| s.as_bytes()).unwrap_or(&[]);

    let hk = Hkdf::<Sha256>::new(salt_bytes, buffer);
    let mut okm = vec![0u8; expanded_length];

    hk.expand(info_bytes, &mut okm)
        .map_err(|_| JsValue::from_str("HKDF expansion failed"))?;

    let arr = Uint8Array::new_with_length(okm.len() as u32);
    arr.copy_from(&okm);
    Ok(arr)
}
