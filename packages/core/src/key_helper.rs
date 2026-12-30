use core::convert::Infallible;
use js_sys::Error as JsError;
use js_sys::{TypeError, Uint8Array};
use rand::{Rng, rngs::StdRng};
use rand::{TryCryptoRng, TryRng};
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

mod batch {
    use super::*;

    // 28 divides the 812 keys of a full upload and bounds the stack used by generate_chunk_into.
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    pub(super) const PRE_KEY_BATCH: usize = 28;
    pub(super) const PAIR_BYTES: usize = 2 * PRIVATE_KEY_LENGTH;

    /// Feeds pre-fetched platform random bytes directly to `CoreKeyPair::generate` without
    /// PRNG expansion so every private key uses its own 32 bytes from the platform CSPRNG.
    pub(super) struct SliceRng<'a> {
        bytes: &'a [u8],
        pos: usize,
    }

    impl<'a> SliceRng<'a> {
        pub(super) fn new(bytes: &'a [u8]) -> Self {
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

    #[inline(never)]
    pub(super) fn pack_pre_keys_with<E>(
        count: usize,
        fill: impl FnMut(&mut [u8]) -> Result<(), E>,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, E> {
        let Some(total_bytes) = count.checked_mul(PAIR_BYTES) else {
            return Ok(None);
        };
        // Expand the random first half in reverse order, so writing a pair
        // never overwrites a key that still needs to be read.
        let mut bytes = Zeroizing::new(vec![0u8; total_bytes]);
        fill_platform_random(&mut bytes[..total_bytes / 2], fill)?;

        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        let simd_count = if count >= PRE_KEY_BATCH {
            count & !3
        } else {
            0
        };
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        let simd_count = 0;

        for i in (simd_count..count).rev() {
            let start = i * PRIVATE_KEY_LENGTH;
            let mut rng = SliceRng::new(&bytes[start..start + PRIVATE_KEY_LENGTH]);
            let pair = CoreKeyPair::generate(&mut rng);
            let dst = &mut bytes[i * PAIR_BYTES..(i + 1) * PAIR_BYTES];
            dst[..PRIVATE_KEY_LENGTH].copy_from_slice(pair.private_key.serialize());
            dst[PRIVATE_KEY_LENGTH..].copy_from_slice(pair.public_key.public_key_bytes());
        }

        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        if simd_count > 0 {
            let table = crate::simd_prekeys::build_basepoint_table();
            for start in (0..simd_count).step_by(PRE_KEY_BATCH).rev() {
                let stop = (start + PRE_KEY_BATCH).min(simd_count);
                bytes.copy_within(
                    start * PRIVATE_KEY_LENGTH..stop * PRIVATE_KEY_LENGTH,
                    start * PAIR_BYTES,
                );
                crate::simd_prekeys::generate_chunk_into(
                    &table,
                    &mut bytes[start * PAIR_BYTES..stop * PAIR_BYTES],
                );
            }
        }

        Ok(Some(bytes))
    }
}

/// Generates `count` one-time keys, each a 32-byte private key followed by its raw 32-byte public key.
/// Every private key reads 32 fresh bytes from the platform CSPRNG in chunks of at most 65,536 bytes.
/// When `out` is provided with length `count * 64`, keys are written directly into it without allocating
/// a new JS `Uint8Array`. The caller must clear the buffer after copying the pairs into its key store.
#[wasm_bindgen(js_name = _generatePreKeyBatch)]
pub fn generate_pre_key_batch(count: u32, out: Option<Uint8Array>) -> Result<Uint8Array, JsValue> {
    if count == 0 {
        return Ok(out.unwrap_or_else(|| Uint8Array::new_with_length(0)));
    }
    let packed = batch::pack_pre_keys_with(count as usize, getrandom::fill);
    // The scalar backend can spill copies even after PrivateKey::drop. Scrub
    // the returned frame before another call reuses it, including on RNG error.
    zeroize::zeroize_stack::<65536>();
    let bytes = packed
        .map_err(|err| JsValue::from(JsError::new(&format!("platform random failed: {err}"))))?
        .ok_or_else(|| TypeError::new("pre-key batch count overflow"))?;
    if let Some(buf) = out
        && buf.length() as usize == bytes.len()
    {
        buf.copy_from(&bytes[..]);
        return Ok(buf);
    }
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

#[cfg(all(test, target_arch = "wasm32"))]
mod tests {
    use super::batch::{PAIR_BYTES, pack_pre_keys_with};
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
            for pair in bytes.as_chunks::<PAIR_BYTES>().0 {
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
    fn edge_scalars_match_individual_keys() {
        // Test clamping bits, all-zero, all-ones, Ed25519 group order L multiples,
        // carry boundaries, and all 256 single-bit scalars through the SIMD path (count >= 28).
        let mut scalars: Vec<[u8; 32]> = vec![
            [0x00; 32],
            [0xff; 32],
            [0x01; 32],
            [0x07; 32],
            [0x08; 32],
            [0x77; 32],
            [0x7f; 32],
            [0x80; 32],
            [0x88; 32],
            [0xaa; 32],
            [0x55; 32],
            // Ed25519 group order L (little-endian), L - 1, L + 1, 8 * L
            [
                0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9,
                0xde, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x10,
            ],
            [
                0xec, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9,
                0xde, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x10,
            ],
            [
                0xee, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9,
                0xde, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x10,
            ],
            [
                0x68, 0x9f, 0xaa, 0xe7, 0xd2, 0x18, 0x93, 0xc0, 0xb2, 0xe7, 0xbb, 0x17, 0xf6, 0xcc,
                0x0f, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x80,
            ],
        ];
        // Clamping edge bytes on byte 0 and byte 31
        for low in [0x00u8, 0x01, 0x07, 0x08, 0xf8, 0xff] {
            for high in [0x00u8, 0x3f, 0x40, 0x7f, 0x80, 0xc0, 0xff] {
                let mut s = [0u8; 32];
                s[0] = low;
                s[31] = high;
                scalars.push(s);
            }
        }
        // All 256 single-bit scalars
        for bit in 0..256 {
            let mut s = [0u8; 32];
            s[bit >> 3] = 1 << (bit & 7);
            scalars.push(s);
        }
        // Pad to multiple of 4 so every scalar exercises simd_prekeys::generate_chunk_into
        while !scalars.len().is_multiple_of(4) || scalars.len() < 28 {
            scalars.push([0x3c; 32]);
        }
        let raw: Vec<u8> = scalars.iter().flat_map(|s| s.iter().copied()).collect();
        let mut offset = 0usize;
        let bytes = pack_pre_keys_with(scalars.len(), |dst| -> Result<(), Infallible> {
            dst.copy_from_slice(&raw[offset..offset + dst.len()]);
            offset += dst.len();
            Ok(())
        })
        .expect("fill succeeds")
        .expect("valid count");
        assert_eq!(bytes.len(), scalars.len() * PAIR_BYTES);
        for (i, pair) in bytes.as_chunks::<PAIR_BYTES>().0.iter().enumerate() {
            let mut single_rng = super::batch::SliceRng::new(&scalars[i]);
            let expected = CoreKeyPair::generate(&mut single_rng);
            assert_eq!(
                &pair[..PRIVATE_KEY_LENGTH],
                expected.private_key.serialize(),
                "private mismatch at edge scalar {i}"
            );
            assert_eq!(
                &pair[PRIVATE_KEY_LENGTH..],
                expected.public_key.public_key_bytes(),
                "public mismatch at edge scalar {i}"
            );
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
