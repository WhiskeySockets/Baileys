use js_sys::{Reflect, Uint8Array};
use wacore_libsignal::crypto::{CryptoProviderError, RustCryptoProvider, SymmetricCryptoProvider};
use wasm_bindgen::prelude::*;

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
    fn update(this: &NodeCipher, input: &[u8]) -> Result<Uint8Array, JsValue>;

    #[wasm_bindgen(method, structural, catch, js_name = final)]
    fn finish(this: &NodeCipher) -> Result<Uint8Array, JsValue>;

    #[wasm_bindgen(catch, js_name = createHmac)]
    fn create_hmac(algorithm: &str, key: &[u8]) -> Result<NodeHmac, JsValue>;

    #[wasm_bindgen(method, structural, catch, js_name = update)]
    fn update_hmac(this: &NodeHmac, input: &[u8]) -> Result<(), JsValue>;

    #[wasm_bindgen(method, structural, catch)]
    fn digest(this: &NodeHmac) -> Result<Uint8Array, JsValue>;
}

pub(crate) fn pairwise_provider(payload_len: usize) -> &'static dyn SymmetricCryptoProvider {
    if cfg!(target_arch = "wasm32") && payload_len >= NATIVE_CBC_MIN_BYTES {
        &NodePairwiseCrypto
    } else {
        &RustCryptoProvider
    }
}

struct NodePairwiseCrypto;

impl SymmetricCryptoProvider for NodePairwiseCrypto {
    fn aes_256_cbc_encrypt(
        &self,
        key: &[u8; 32],
        iv: &[u8; 16],
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), CryptoProviderError> {
        let cipher = create_cipher(AES_256_CBC, key, iv).map_err(backend_failed)?;
        append_result(&cipher, plaintext, out, backend_failed)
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
        let cipher = create_decipher(AES_256_CBC, key, iv).map_err(backend_failed)?;
        append_result(&cipher, ciphertext, out, decrypt_final_error)
    }

    fn hmac_sha256(&self, key: &[u8], parts: &[&[u8]]) -> Result<[u8; 32], CryptoProviderError> {
        if !parts.iter().any(|part| part.len() >= NATIVE_HMAC_MIN_BYTES) {
            return RustCryptoProvider.hmac_sha256(key, parts);
        }

        let mac = create_hmac("sha256", key).map_err(backend_failed)?;
        for part in parts {
            mac.update_hmac(part).map_err(backend_failed)?;
        }
        let digest = mac.digest().map_err(backend_failed)?;
        let mut out = [0; 32];
        if digest.length() as usize != out.len() {
            return Err(CryptoProviderError::BackendFailed);
        }
        digest.copy_to(&mut out);
        Ok(out)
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
    let body = CipherOutput(cipher.update(input).map_err(backend_failed)?);
    let tail = CipherOutput(cipher.finish().map_err(final_error)?);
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
    fn matches_rust_cbc_at_large_sizes() {
        let key = [8; 32];
        let iv = [3; 16];
        for size in [NATIVE_CBC_MIN_BYTES, 64 * 1024 + 1] {
            let plaintext = vec![7; size];
            let mut native = vec![1, 2];
            let mut reference = native.clone();
            NodePairwiseCrypto
                .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut native)
                .unwrap();
            RustCryptoProvider
                .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut reference)
                .unwrap();
            assert_eq!(native, reference);

            let mut decoded = vec![4, 5];
            NodePairwiseCrypto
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
        NodePairwiseCrypto
            .aes_256_cbc_encrypt(&key, &iv, &plaintext, &mut ciphertext)
            .unwrap();
        let penultimate_block_last_byte = ciphertext.len() - 17;
        ciphertext[penultimate_block_last_byte] ^= 0x10;
        let mut out = vec![1, 2];
        assert_eq!(
            NodePairwiseCrypto.aes_256_cbc_decrypt(&key, &iv, &ciphertext, &mut out),
            Err(CryptoProviderError::AuthFailed)
        );
        assert_eq!(out, [1, 2]);
    }

    #[test]
    fn matches_rust_hmac_for_multiple_parts() {
        let payload = vec![9; NATIVE_HMAC_MIN_BYTES];
        let parts: &[&[u8]] = &[b"first", &payload, b"last"];
        assert_eq!(
            NodePairwiseCrypto.hmac_sha256(b"key", parts).unwrap(),
            RustCryptoProvider.hmac_sha256(b"key", parts).unwrap()
        );
    }
}
