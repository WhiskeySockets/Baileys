use core::convert::Infallible;
use js_sys::{Error as JsError, TypeError, Uint8Array};
use rand::{Rng, TryCryptoRng, TryRng, rngs::StdRng};
use serde::Serialize;
use tsify::Tsify;
use wacore_libsignal::core::{KeyPair as CoreKeyPair, PrivateKey as CorePrivateKey};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

pub use crate::curve::KeyPair;
use crate::js_input;

const PRIVATE_KEY_LENGTH: usize = 32;
// Web Crypto getRandomValues rejects buffers larger than 65,536 bytes.
const MAX_PLATFORM_RANDOM_BYTES: usize = 65_536;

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

// 28 divides the 812 keys of a full upload and bounds the stack used by generate_batch.
const PRE_KEY_BATCH: usize = 28;
const PAIR_BYTES: usize = 2 * PRIVATE_KEY_LENGTH;

/// Feeds pre-fetched platform random bytes directly to `CoreKeyPair::generate*` without
/// PRNG expansion so every private key uses its own 32 bytes from the platform CSPRNG.
struct SliceRng<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> SliceRng<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }
}

impl TryRng for SliceRng<'_> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut buf = [0u8; 4];
        self.try_fill_bytes(&mut buf)?;
        Ok(u32::from_le_bytes(buf))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut buf = [0u8; 8];
        self.try_fill_bytes(&mut buf)?;
        Ok(u64::from_le_bytes(buf))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        let end = self.pos + dst.len();
        dst.copy_from_slice(&self.bytes[self.pos..end]);
        self.pos = end;
        Ok(())
    }
}

impl TryCryptoRng for SliceRng<'_> {}

fn fill_platform_random<E>(
    buf: &mut [u8],
    mut fill: impl FnMut(&mut [u8]) -> Result<(), E>,
) -> Result<(), E> {
    for chunk in buf.chunks_mut(MAX_PLATFORM_RANDOM_BYTES) {
        fill(chunk)?;
    }
    Ok(())
}

fn pack_pre_keys_with<E>(
    count: usize,
    fill: impl FnMut(&mut [u8]) -> Result<(), E>,
) -> Result<Option<Zeroizing<Vec<u8>>>, E> {
    let Some(total_bytes) = count.checked_mul(PAIR_BYTES) else {
        return Ok(None);
    };
    let Some(random_bytes_len) = count.checked_mul(PRIVATE_KEY_LENGTH) else {
        return Ok(None);
    };

    let mut raw_privs = Zeroizing::new(vec![0u8; random_bytes_len]);
    fill_platform_random(&mut raw_privs, fill)?;

    let mut bytes = Zeroizing::new(vec![0u8; total_bytes]);
    let mut offset = 0;
    let mut priv_offset = 0;
    let mut remaining = count;

    while remaining >= PRE_KEY_BATCH {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            crate::simd_prekeys::generate_chunk_into(
                &mut bytes[offset..offset + PRE_KEY_BATCH * PAIR_BYTES],
                &raw_privs[priv_offset..priv_offset + PRE_KEY_BATCH * PRIVATE_KEY_LENGTH],
            );
            offset += PRE_KEY_BATCH * PAIR_BYTES;
            priv_offset += PRE_KEY_BATCH * PRIVATE_KEY_LENGTH;
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut slice_rng = SliceRng::new(
                &raw_privs[priv_offset..priv_offset + PRE_KEY_BATCH * PRIVATE_KEY_LENGTH],
            );
            let pairs = CoreKeyPair::generate_batch::<PRE_KEY_BATCH>(&mut slice_rng);
            for pair in &pairs {
                bytes[offset..offset + PRIVATE_KEY_LENGTH]
                    .copy_from_slice(pair.private_key.serialize());
                bytes[offset + PRIVATE_KEY_LENGTH..offset + PAIR_BYTES]
                    .copy_from_slice(pair.public_key.public_key_bytes());
                offset += PAIR_BYTES;
            }
            priv_offset += PRE_KEY_BATCH * PRIVATE_KEY_LENGTH;
        }
        remaining -= PRE_KEY_BATCH;
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    if remaining >= 4 {
        let simd_count = remaining & !3;
        crate::simd_prekeys::generate_chunk_into(
            &mut bytes[offset..offset + simd_count * PAIR_BYTES],
            &raw_privs[priv_offset..priv_offset + simd_count * PRIVATE_KEY_LENGTH],
        );
        offset += simd_count * PAIR_BYTES;
        priv_offset += simd_count * PRIVATE_KEY_LENGTH;
        remaining -= simd_count;
    }

    if remaining > 0 {
        let mut slice_rng = SliceRng::new(&raw_privs[priv_offset..]);
        for _ in 0..remaining {
            let pair = CoreKeyPair::generate(&mut slice_rng);
            bytes[offset..offset + PRIVATE_KEY_LENGTH]
                .copy_from_slice(pair.private_key.serialize());
            bytes[offset + PRIVATE_KEY_LENGTH..offset + PAIR_BYTES]
                .copy_from_slice(pair.public_key.public_key_bytes());
            offset += PAIR_BYTES;
        }
    }

    Ok(Some(bytes))
}

/// Generates `count` one-time keys, each a 32-byte private key followed by its raw 32-byte public key.
/// Every private key reads 32 fresh bytes from the platform CSPRNG in chunks of at most 65,536 bytes.
/// The caller must clear the temporary buffer after copying the pairs into its key store.
#[wasm_bindgen(js_name = _generatePreKeyBatch)]
pub fn generate_pre_key_batch(count: u32) -> Result<Uint8Array, JsValue> {
    if count == 0 {
        return Ok(Uint8Array::new_with_length(0));
    }
    let bytes = pack_pre_keys_with(count as usize, getrandom::fill)
        .map_err(|err| JsValue::from(JsError::new(&format!("platform random failed: {err}"))))?
        .ok_or_else(|| TypeError::new("pre-key batch count overflow"))?;
    Ok(Uint8Array::from(&bytes[..]))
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

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;
    use wasm_bindgen_test::wasm_bindgen_test;

    #[wasm_bindgen_test]
    fn batches_match_individual_keys_in_rng_order() {
        for count in [0, 1, 4, 27, 28, 29, 56, 812] {
            let mut batch_src = StdRng::from_seed([42; 32]);
            let mut single = StdRng::from_seed([42; 32]);
            let bytes = pack_pre_keys_with(count, |dst| -> Result<(), Infallible> {
                batch_src.fill_bytes(dst);
                Ok(())
            })
            .expect("fill succeeds")
            .expect("valid count");
            assert_eq!(bytes.len(), count * PAIR_BYTES);
            for pair in bytes.chunks_exact(PAIR_BYTES) {
                let expected = CoreKeyPair::generate(&mut single);
                assert_eq!(
                    &pair[..PRIVATE_KEY_LENGTH],
                    expected.private_key.serialize()
                );
                assert_eq!(
                    &pair[PRIVATE_KEY_LENGTH..],
                    expected.public_key.public_key_bytes()
                );
            }
        }
    }

    #[wasm_bindgen_test]
    fn platform_random_uses_32_bytes_per_key_in_64kib_chunks() {
        for count in [0, 1, 4, 28, 812, 2049] {
            let mut chunk_sizes = Vec::new();
            let mut seq: u8 = 1;
            let bytes = pack_pre_keys_with(count, |dst| -> Result<(), &'static str> {
                assert!(dst.len() <= MAX_PLATFORM_RANDOM_BYTES);
                chunk_sizes.push(dst.len());
                for b in dst.iter_mut() {
                    *b = seq;
                    seq = seq.wrapping_add(1);
                }
                Ok(())
            })
            .expect("fill succeeds")
            .expect("valid count");
            assert_eq!(bytes.len(), count * PAIR_BYTES);
            let total_random: usize = chunk_sizes.iter().sum();
            assert_eq!(total_random, count * PRIVATE_KEY_LENGTH);
            if count == 2049 {
                assert_eq!(chunk_sizes, vec![65_536, 32]);
            }
        }
    }

    #[wasm_bindgen_test]
    fn platform_random_fails_whole_call_when_second_read_fails() {
        let mut calls = 0usize;
        let result = pack_pre_keys_with(2049, |dst| -> Result<(), &'static str> {
            calls += 1;
            if calls == 2 {
                return Err("second entropy read failed");
            }
            dst.fill(0x5a);
            Ok(())
        });
        assert_eq!(calls, 2);
        assert!(result.is_err());
    }
}
