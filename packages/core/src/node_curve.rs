//! Synchronous curve operations for the Signal engine. Everything else,
//! including randomness, the transcript and the ratchet, stays in Rust.
use js_sys::{Object, Reflect, Uint8Array};
use rand::{Rng, rngs::StdRng};
use subtle::ConstantTimeEq;
use wacore_libsignal::crypto::ProviderCrypto;
use wacore_libsignal::engine::{self, CryptoProvider, Error, RandomSource, RustCrypto};
use wasm_bindgen::prelude::*;

use crate::node_crypto::bytes;

#[wasm_bindgen(
    inline_js = "export function loadNodeCrypto() { return process.getBuiltinModule('node:crypto'); }"
)]
extern "C" {
    #[wasm_bindgen(catch, js_name = loadNodeCrypto)]
    fn load_node_crypto() -> Result<NodeCrypto, JsValue>;
}

#[wasm_bindgen]
extern "C" {
    type NodeCrypto;
    type KeyObject;

    #[wasm_bindgen(method, structural, catch, js_name = createPrivateKey)]
    fn create_private_key(this: &NodeCrypto, options: &Object) -> Result<KeyObject, JsValue>;
    #[wasm_bindgen(method, structural, catch, js_name = createPublicKey)]
    fn create_public_key(this: &NodeCrypto, options: &JsValue) -> Result<KeyObject, JsValue>;
    #[wasm_bindgen(method, structural, catch, js_name = diffieHellman)]
    fn diffie_hellman(this: &NodeCrypto, options: &Object) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, structural, catch, js_name = export)]
    fn export_key(this: &KeyObject, options: &Object) -> Result<JsValue, JsValue>;
}

// Importing the functions by name would stop the whole core from loading on a
// runtime that lacks one of them.
thread_local! {
    static CRYPTO: Option<NodeCrypto> = load_node_crypto().ok();
}

fn with_crypto<T>(call: impl FnOnce(&NodeCrypto) -> Result<T, JsValue>) -> Result<T, JsValue> {
    CRYPTO.with(|crypto| call(crypto.as_ref().ok_or(JsValue::UNDEFINED)?))
}

// RFC 8410 PKCS#8 and SubjectPublicKeyInfo headers. The final OCTET STRING
// or BIT STRING holds exactly 32 bytes.
const PRIVATE: &[u8] = &[48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32];
const X25519: &[u8] = &[48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0];

struct Secret(Uint8Array);
impl Drop for Secret {
    fn drop(&mut self) {
        self.0.fill(0, 0, self.0.length());
    }
}

fn options(kind: &str) -> Result<Object, JsValue> {
    let opts = Object::new();
    Reflect::set(&opts, &"format".into(), &"der".into())?;
    Reflect::set(&opts, &"type".into(), &kind.into())?;
    Ok(opts)
}

fn der(prefix: &[u8], key: &[u8; 32]) -> Uint8Array {
    // Hand JS one copy, without creating subarray views for both halves.
    let mut encoded = zeroize::Zeroizing::new([0u8; 48]);
    let end = prefix.len() + key.len();
    encoded[..prefix.len()].copy_from_slice(prefix);
    encoded[prefix.len()..end].copy_from_slice(key);
    Uint8Array::from(&encoded[..end])
}

fn private_key(private: &[u8; 32]) -> Result<KeyObject, JsValue> {
    // No PEM, JS strings, pooled buffers or persistent KeyObjects.
    let opts = options("pkcs8")?;
    let encoded = Secret(der(PRIVATE, private));
    Reflect::set(&opts, &"key".into(), &encoded.0)?;
    with_crypto(|crypto| crypto.create_private_key(&opts))
}

fn public_key(public: &[u8; 32]) -> Result<KeyObject, JsValue> {
    let opts = options("spki")?;
    Reflect::set(&opts, &"key".into(), &der(X25519, public))?;
    with_crypto(|crypto| crypto.create_public_key(&opts))
}

fn derive(private: &KeyObject) -> Result<[u8; 32], JsValue> {
    let public = with_crypto(|crypto| crypto.create_public_key(private))?;
    let serialized = public.export_key(&options("spki")?)?;
    decode_public(&bytes(serialized)?)
}

fn decode_public(serialized: &Uint8Array) -> Result<[u8; 32], JsValue> {
    let mut der = [0; 44];
    if serialized.length() != 44 {
        return Err(JsValue::UNDEFINED);
    }
    serialized.copy_to(&mut der);
    let Some(key) = der.strip_prefix(X25519) else {
        return Err(JsValue::UNDEFINED);
    };
    key.try_into().map_err(|_| JsValue::UNDEFINED)
}

fn agree(private: &KeyObject, public: &[u8; 32]) -> Result<[u8; 32], JsValue> {
    let peer = public_key(public)?;
    let opts = Object::new();
    Reflect::set(&opts, &"privateKey".into(), private)?;
    Reflect::set(&opts, &"publicKey".into(), &peer)?;
    let shared = with_crypto(|crypto| crypto.diffie_hellman(&opts))?;
    read_secret(Secret(bytes(shared)?))
}

fn read_secret(result: Secret) -> Result<[u8; 32], JsValue> {
    if result.0.length() != 32 {
        return Err(JsValue::UNDEFINED);
    }
    let mut shared = [0; 32];
    result.0.copy_to(&mut shared);
    Ok(shared)
}

fn checked(shared: [u8; 32]) -> engine::Result<[u8; 32]> {
    if bool::from(shared.ct_eq(&[0; 32])) {
        Err(Error::Crypto)
    } else {
        Ok(shared)
    }
}

pub(super) struct SessionRandom<'a>(pub &'a mut StdRng);

impl RandomSource for SessionRandom<'_> {
    fn fill(&mut self, out: &mut [u8]) -> engine::Result<()> {
        self.0.fill_bytes(out);
        Ok(())
    }
}

pub(crate) struct NodeCurve(ProviderCrypto<'static>);
impl NodeCurve {
    pub(crate) fn new(payload_len: usize) -> Self {
        Self(ProviderCrypto::new(crate::node_crypto::payload_provider(
            payload_len,
        )))
    }
}

impl CryptoProvider for NodeCurve {
    fn public_key(&self, private: &[u8; 32]) -> engine::Result<[u8; 32]> {
        private_key(private)
            .and_then(|key| derive(&key))
            .or_else(|_| RustCrypto.public_key(private))
    }
    fn agreement(&self, private: &[u8; 32], public: &[u8; 32]) -> engine::Result<[u8; 32]> {
        match private_key(private).and_then(|key| agree(&key, public)) {
            Ok(shared) => checked(shared),
            Err(_) => RustCrypto.agreement(private, public),
        }
    }
    fn agreement_batch<const N: usize>(
        &self,
        pairs: &[(&[u8; 32], &[u8; 32]); N],
        output: &mut [[u8; 32]; N],
    ) -> engine::Result<()> {
        // Three or four pairs. Import each private key once, only for
        // its agreements, matching references without comparing secrets.
        for (i, (private, _)) in pairs.iter().copied().enumerate() {
            if pairs[..i]
                .iter()
                .any(|(source, _)| std::ptr::eq(*source, private))
            {
                continue;
            }
            let key = private_key(private).ok();
            for ((source, public), out) in pairs[i..].iter().copied().zip(&mut output[i..]) {
                if std::ptr::eq(source, private) {
                    *out = match key.as_ref().and_then(|key| agree(key, public).ok()) {
                        Some(shared) => checked(shared)?,
                        None => RustCrypto.agreement(private, public)?,
                    };
                }
            }
        }
        Ok(())
    }
    fn public_key_and_agreement(
        &self,
        private: &[u8; 32],
        public: &[u8; 32],
    ) -> engine::Result<([u8; 32], [u8; 32])> {
        let result = private_key(private).and_then(|key| Ok((derive(&key)?, agree(&key, public)?)));
        match result {
            Ok((own, shared)) => Ok((own, checked(shared)?)),
            Err(_) => RustCrypto.public_key_and_agreement(private, public),
        }
    }
    fn verify(
        &self,
        public: &[u8; 32],
        message: &[u8],
        signature: &[u8; 64],
    ) -> engine::Result<()> {
        // Keep XEdDSA acceptance identical to the protocol implementation.
        RustCrypto.verify(public, message, signature)
    }
    fn sign(
        &self,
        private: &[u8; 32],
        message: &[u8],
        random: &mut dyn RandomSource,
    ) -> engine::Result<[u8; 64]> {
        RustCrypto.sign(private, message, random)
    }
    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        RustCrypto.sha256(data)
    }
    fn hmac_sha256(&self, key: &[u8], parts: &[&[u8]]) -> engine::Result<[u8; 32]> {
        self.0.hmac_sha256(key, parts)
    }
    fn chain_step(&self, key: &[u8; 32]) -> engine::Result<([u8; 32], [u8; 32])> {
        self.0.chain_step(key)
    }
    fn hkdf_sha256(
        &self,
        salt: &[u8],
        input: &[u8],
        info: &[u8],
        output: &mut [u8],
    ) -> engine::Result<()> {
        RustCrypto.hkdf_sha256(salt, input, info, output)
    }
    fn hkdf_sha256_zero_salt(
        &self,
        input: &[u8],
        info: &[u8],
        output: &mut [u8],
    ) -> engine::Result<()> {
        RustCrypto.hkdf_sha256_zero_salt(input, info, output)
    }
    fn encrypt_cbc(
        &self,
        key: &[u8; 32],
        iv: &[u8; 16],
        plaintext: &[u8],
    ) -> engine::Result<Vec<u8>> {
        self.0.encrypt_cbc(key, iv, plaintext)
    }
    fn decrypt_cbc(
        &self,
        key: &[u8; 32],
        iv: &[u8; 16],
        ciphertext: &[u8],
    ) -> engine::Result<Vec<u8>> {
        self.0.decrypt_cbc(key, iv, ciphertext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasm_bindgen_test::wasm_bindgen_test as test;

    #[test]
    fn native_curve_operations_match_the_engine_on_fixed_keys() {
        let provider = NodeCurve::new(0);
        let other = RustCrypto.public_key(&[61; 32]).unwrap();
        let private = [23; 32];
        let expected = RustCrypto
            .public_key_and_agreement(&private, &other)
            .unwrap();
        // Older runtimes have no process.getBuiltinModule and stay in WASM.
        if CRYPTO.with(Option::is_some) {
            let imported = private_key(&private).unwrap();
            assert_eq!(derive(&imported).unwrap(), expected.0);
            assert!(agree(&imported, &other).unwrap() == expected.1);
        }
        let actual = provider.public_key_and_agreement(&private, &other).unwrap();
        assert!(actual == expected);
        let peers = [
            (&private, &other),
            (&[8; 32], &other),
            (&private, &expected.0),
        ];
        let mut old = [[0; 32]; 3];
        let mut new = [[0; 32]; 3];
        RustCrypto.agreement_batch(&peers, &mut old).unwrap();
        provider.agreement_batch(&peers, &mut new).unwrap();
        assert!(old == new);
    }

    #[test]
    fn refuses_zero_secrets_and_low_order_peers() {
        let provider = NodeCurve::new(0);
        assert!(checked([0; 32]).is_err());
        let mut one = [0; 32];
        one[0] = 1;
        for peer in [[0; 32], one] {
            assert!(provider.agreement(&[7; 32], &peer).is_err());
            assert!(provider.public_key_and_agreement(&[7; 32], &peer).is_err());
            assert!(
                provider
                    .agreement_batch(&[(&[7; 32], &peer)], &mut [[0; 32]; 1])
                    .is_err()
            );
        }
    }

    #[test]
    fn rejects_an_unexpected_native_key_encoding() {
        let wrong = der(X25519, &[11; 32]);
        wrong.set_index(8, 0);
        assert!(decode_public(&wrong).is_err());
        assert!(decode_public(&wrong.subarray(0, 43)).is_err());
    }

    #[test]
    fn rejects_and_clears_a_short_shared_secret() {
        let bytes = Uint8Array::new_with_length(31);
        bytes.fill(8, 0, 31);
        assert!(read_secret(Secret(bytes.clone())).is_err());
        assert!(bytes.to_vec() == [0; 31]);
    }

    #[test]
    fn scrubs_the_js_array_before_releasing_it() {
        let bytes = Uint8Array::new_with_length(48);
        bytes.fill(7, 0, 48);
        drop(Secret(bytes.clone()));
        assert!(bytes.to_vec() == [0; 48]);
    }
}
