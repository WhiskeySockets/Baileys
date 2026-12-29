use js_sys::{Reflect, Uint8Array};
use wacore_libsignal::crypto::{CryptoProviderError, RustCryptoProvider, SymmetricCryptoProvider};
use wasm_bindgen::prelude::*;

// CBC encryption is serial. On receive the WASM cipher processes blocks
// together and still beats the runtime round trip for ordinary texts.
const BUN_CBC_ENCRYPT_MIN_BYTES: usize = 128;
// Each cipher leaves about 2 KB for Node's garbage collector, which a short
// text doesn't earn back.
const NODE_CBC_ENCRYPT_MIN_BYTES: usize = 400;
const NATIVE_CBC_MIN_BYTES: usize = 16 * 1024;
const NATIVE_HMAC_MIN_BYTES: usize = 16 * 1024;
const AES_256_CBC: &str = "aes-256-cbc";

#[wasm_bindgen(module = "node:crypto")]
extern "C" {
    type NodeCipher;
    type NodeHmac;

    #[wasm_bindgen(catch, js_name = createCipheriv)]
    fn create_cipher(algorithm: &str, key: &[u8], iv: &[u8]) -> Result<NodeCipher, JsValue>;

    #[wasm_bindgen(catch, js_name = createDecipheriv)]
    fn create_decipher(algorithm: &str, key: &[u8], iv: &[u8]) -> Result<NodeCipher, JsValue>;

    #[wasm_bindgen(method, structural, catch)]
    fn update(this: &NodeCipher, input: &[u8]) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, structural, catch, js_name = final)]
    fn finish(this: &NodeCipher) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(catch, js_name = createHmac)]
    fn create_hmac(algorithm: &str, key: &[u8]) -> Result<NodeHmac, JsValue>;

    #[wasm_bindgen(method, structural, catch, js_name = update)]
    fn update_hmac(this: &NodeHmac, input: &[u8]) -> Result<(), JsValue>;

    #[wasm_bindgen(method, structural, catch)]
    fn digest(this: &NodeHmac) -> Result<JsValue, JsValue>;

    type View;

    // A DataView has none.
    #[wasm_bindgen(method, getter, structural, js_name = BYTES_PER_ELEMENT)]
    fn bytes_per_element(this: &View) -> JsValue;
}

pub(crate) fn on_bun() -> bool {
    Reflect::has(&js_sys::global(), &"Bun".into()).unwrap_or(false)
}

pub(crate) fn encryption_provider(plaintext_len: usize) -> &'static dyn SymmetricCryptoProvider {
    let min = if plaintext_len >= BUN_CBC_ENCRYPT_MIN_BYTES && on_bun() {
        BUN_CBC_ENCRYPT_MIN_BYTES
    } else {
        NODE_CBC_ENCRYPT_MIN_BYTES
    };
    provider(plaintext_len, min)
}

pub(crate) fn payload_provider(payload_len: usize) -> &'static dyn SymmetricCryptoProvider {
    provider(payload_len, NATIVE_CBC_MIN_BYTES)
}

fn provider(len: usize, min: usize) -> &'static dyn SymmetricCryptoProvider {
    if cfg!(target_arch = "wasm32") && len >= min {
        &NodePayloadCrypto
    } else {
        &RustCryptoProvider
    }
}

struct NodePayloadCrypto;

impl SymmetricCryptoProvider for NodePayloadCrypto {
    fn aes_256_cbc_encrypt(
        &self,
        key: &[u8; 32],
        iv: &[u8; 16],
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), CryptoProviderError> {
        // The IV is fixed by the caller, so a second run gives the same bytes.
        or_wasm(node_cbc_encrypt(key, iv, plaintext, out), || {
            RustCryptoProvider.aes_256_cbc_encrypt(key, iv, plaintext, out)
        })
    }

    fn aes_256_cbc_decrypt(
        &self,
        key: &[u8; 32],
        iv: &[u8; 16],
        ciphertext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), CryptoProviderError> {
        if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
            return Err(CryptoProviderError::BadInput);
        }
        or_wasm(node_cbc_decrypt(key, iv, ciphertext, out), || {
            RustCryptoProvider.aes_256_cbc_decrypt(key, iv, ciphertext, out)
        })
    }

    fn hmac_sha256_chain_step(
        &self,
        key: &[u8; 32],
    ) -> Result<([u8; 32], [u8; 32]), CryptoProviderError> {
        // Keep the keyed SHA-256 state shared between the two one-byte inputs.
        RustCryptoProvider.hmac_sha256_chain_step(key)
    }

    fn hmac_sha256(&self, key: &[u8], parts: &[&[u8]]) -> Result<[u8; 32], CryptoProviderError> {
        if !parts.iter().any(|part| part.len() >= NATIVE_HMAC_MIN_BYTES) {
            return RustCryptoProvider.hmac_sha256(key, parts);
        }

        or_wasm(node_hmac_sha256(key, parts), || {
            RustCryptoProvider.hmac_sha256(key, parts)
        })
    }
}

/// node:crypto can refuse a call that WASM still handles, for example after
/// `crypto.setFips(true)`. Only that error is retried. A failed authentication
/// is final. The node functions leave `out` unchanged when they fail.
fn or_wasm<T>(
    native: Result<T, CryptoProviderError>,
    wasm: impl FnOnce() -> Result<T, CryptoProviderError>,
) -> Result<T, CryptoProviderError> {
    match native {
        Err(CryptoProviderError::BackendFailed) => wasm(),
        result => result,
    }
}

fn node_cbc_encrypt(
    key: &[u8; 32],
    iv: &[u8; 16],
    plaintext: &[u8],
    out: &mut Vec<u8>,
) -> Result<(), CryptoProviderError> {
    let cipher = create_cipher(AES_256_CBC, key, iv).map_err(backend_failed)?;
    append_result(&cipher, plaintext, out, backend_failed)
}

fn node_cbc_decrypt(
    key: &[u8; 32],
    iv: &[u8; 16],
    ciphertext: &[u8],
    out: &mut Vec<u8>,
) -> Result<(), CryptoProviderError> {
    let cipher = create_decipher(AES_256_CBC, key, iv).map_err(backend_failed)?;
    append_result(&cipher, ciphertext, out, decrypt_final_error)
}

fn node_hmac_sha256(key: &[u8], parts: &[&[u8]]) -> Result<[u8; 32], CryptoProviderError> {
    let mac = create_hmac("sha256", key).map_err(backend_failed)?;
    for part in parts {
        mac.update_hmac(part).map_err(backend_failed)?;
    }
    let digest = mac.digest().and_then(bytes).map_err(backend_failed)?;
    let mut out = [0; 32];
    if digest.length() as usize != out.len() {
        return Err(CryptoProviderError::BackendFailed);
    }
    digest.copy_to(&mut out);
    Ok(out)
}

/// Only a byte array may be read as one. Reading anything else throws past the
/// caller, which then can't fall back to WASM, or converts wider elements.
/// `instanceof` would refuse the arrays of another realm.
pub(crate) fn bytes(value: JsValue) -> Result<Uint8Array, JsValue> {
    if js_sys::ArrayBuffer::is_view(&value)
        && value.unchecked_ref::<View>().bytes_per_element() == 1
    {
        Ok(value.unchecked_into())
    } else {
        Err(JsValue::UNDEFINED)
    }
}

fn backend_failed(_: JsValue) -> CryptoProviderError {
    CryptoProviderError::BackendFailed
}

fn decrypt_final_error(error: JsValue) -> CryptoProviderError {
    let code = Reflect::get(&error, &JsValue::from_str("code"))
        .ok()
        .and_then(|value| value.as_string());
    match code.as_deref() {
        Some("ERR_OSSL_BAD_DECRYPT" | "ERR_OSSL_EVP_BAD_DECRYPT") => {
            CryptoProviderError::AuthFailed
        }
        _ => CryptoProviderError::BackendFailed,
    }
}

struct CipherOutput(Uint8Array);

impl CipherOutput {
    fn new(value: JsValue) -> Result<Self, CryptoProviderError> {
        bytes(value).map(Self).map_err(backend_failed)
    }
}

impl Drop for CipherOutput {
    fn drop(&mut self) {
        self.0.fill(0, 0, self.0.length());
    }
}

fn append_result(
    cipher: &NodeCipher,
    input: &[u8],
    out: &mut Vec<u8>,
    final_error: impl FnOnce(JsValue) -> CryptoProviderError,
) -> Result<(), CryptoProviderError> {
    let body = CipherOutput::new(cipher.update(input).map_err(backend_failed)?)?;
    let tail = CipherOutput::new(cipher.finish().map_err(final_error)?)?;
    let start = out.len();
    let split = start
        .checked_add(body.0.length() as usize)
        .ok_or(CryptoProviderError::BadInput)?;
    let end = split
        .checked_add(tail.0.length() as usize)
        .ok_or(CryptoProviderError::BadInput)?;
    out.resize(end, 0);
    body.0.copy_to(&mut out[start..split]);
    tail.0.copy_to(&mut out[split..]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasm_bindgen_test::wasm_bindgen_test as test;

    #[test]
    fn accepts_only_views_of_single_bytes() {
        let buffer = js_sys::ArrayBuffer::new(32);
        assert!(bytes(Uint8Array::new(&buffer).into()).is_ok());
        for value in [
            js_sys::DataView::new(&buffer, 0, 32).into(),
            js_sys::Uint16Array::new(&buffer).into(),
            js_sys::Float32Array::new_with_length(32).into(),
            JsValue::from(buffer),
            JsValue::UNDEFINED,
        ] {
            assert!(bytes(value).is_err());
        }
    }

    #[test]
    fn matches_rust_cbc_at_large_sizes() {
        let key = [8; 32];
        let iv = [3; 16];
        for size in [NATIVE_CBC_MIN_BYTES, 64 * 1024 + 1] {
            let plaintext = vec![7; size];
            let mut native = vec![1, 2];
            let mut reference = native.clone();
            NodePayloadCrypto
                .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut native)
                .unwrap();
            RustCryptoProvider
                .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut reference)
                .unwrap();
            assert_eq!(native, reference);

            let mut decoded = vec![4, 5];
            NodePayloadCrypto
                .aes_256_cbc_decrypt(&key, &iv, &reference[2..], &mut decoded)
                .unwrap();
            assert_eq!(&decoded[..2], &[4, 5]);
            assert_eq!(&decoded[2..], plaintext);
        }
    }

    #[test]
    fn rejects_wrong_padding_before_appending_plaintext() {
        let key = [8; 32];
        let iv = [3; 16];
        let plaintext = vec![7; NATIVE_CBC_MIN_BYTES];
        let mut ciphertext = Vec::new();
        NodePayloadCrypto
            .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut ciphertext)
            .unwrap();
        let penultimate_block_last_byte = ciphertext.len() - 17;
        ciphertext[penultimate_block_last_byte] ^= 0x10;
        let mut out = vec![1, 2];
        assert_eq!(
            NodePayloadCrypto.aes_256_cbc_decrypt(&key, &iv, &ciphertext, &mut out),
            Err(CryptoProviderError::AuthFailed)
        );
        assert_eq!(out, [1, 2]);
    }

    #[test]
    fn matches_rust_hmac_for_multiple_parts() {
        let payload = vec![9; NATIVE_HMAC_MIN_BYTES];
        let parts: &[&[u8]] = &[b"first", &payload, b"last"];
        assert_eq!(
            NodePayloadCrypto.hmac_sha256(b"key", parts).unwrap(),
            RustCryptoProvider.hmac_sha256(b"key", parts).unwrap()
        );
    }
}
