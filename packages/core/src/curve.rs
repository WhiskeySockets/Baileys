use js_sys::Uint8Array;
use rand::rngs::StdRng;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use subtle::{Choice, ConditionallySelectable, ConstantTimeEq};
use tsify::Tsify;
use wacore_libsignal::{
    core::{KeyPair as CoreKeyPair, PrivateKey as CorePrivateKey, PublicKey as CorePublicKey},
    protocol::CurveError,
};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

/// A cryptographic key pair containing public and private keys
#[derive(Debug, Clone, Serialize, Deserialize, Tsify)]
#[tsify(into_wasm_abi)]
#[serde(rename_all = "camelCase")]
pub struct KeyPair {
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub pub_key: Vec<u8>,
    #[tsify(type = "Uint8Array")]
    #[serde(with = "serde_bytes")]
    pub priv_key: Vec<u8>,
}

#[wasm_bindgen(js_name = generateKeyPair)]
pub fn generate_key_pair() -> KeyPair {
    let pair = CoreKeyPair::generate(&mut rand::make_rng::<StdRng>());

    KeyPair {
        pub_key: pair.public_key.serialize().to_vec(),
        priv_key: pair.private_key.serialize().to_vec(),
    }
}

fn map_err(err: CurveError) -> JsValue {
    JsValue::from_str(&err.to_string())
}

#[inline(always)]
fn parse_private_key(bytes: &[u8]) -> Result<CorePrivateKey, JsValue> {
    CorePrivateKey::deserialize(bytes).map_err(map_err)
}

pub(crate) fn decode_public_key(bytes: &[u8]) -> Result<CorePublicKey, CurveError> {
    if bytes.len() == CorePublicKey::RAW_KEY_LEN {
        CorePublicKey::from_djb_public_key_bytes(bytes)
    } else {
        CorePublicKey::deserialize(bytes)
    }
}

#[inline(always)]
fn parse_public_key(bytes: &[u8]) -> Result<CorePublicKey, JsValue> {
    match bytes {
        [0x05, ..] if bytes.len() == CorePublicKey::SERIALIZED_KEY_LEN => (),
        _ if bytes.len() == CorePublicKey::RAW_KEY_LEN => (),
        _ => {
            return Err(JsValue::from_str(&format!(
                "Invalid public key length: {}",
                bytes.len()
            )));
        }
    }
    decode_public_key(bytes).map_err(map_err)
}

#[wasm_bindgen(js_name = calculateAgreement)]
pub fn calculate_agreement(
    public_key_bytes: &[u8],
    private_key_bytes: &[u8],
) -> Result<Uint8Array, JsValue> {
    let pub_len = public_key_bytes.len();
    if pub_len != 32 && pub_len != 33 {
        return Err(JsValue::from_str("Invalid public key"));
    }
    if private_key_bytes.len() != 32 {
        return Err(JsValue::from_str("Incorrect private key length"));
    }

    let priv_key = parse_private_key(private_key_bytes)?;
    let pub_key = parse_public_key(public_key_bytes)?;
    let secret = priv_key.calculate_agreement(&pub_key).map_err(map_err)?;

    let result = Uint8Array::new_with_length(secret.len() as u32);
    result.copy_from(secret.as_ref());
    Ok(result)
}

#[wasm_bindgen(js_name = calculateSignature)]
pub fn calculate_signature(
    private_key_bytes: &[u8],
    message: &[u8],
) -> Result<Uint8Array, JsValue> {
    let len = private_key_bytes.len();
    if len == 0 {
        return Err(JsValue::from_str("Invalid private key type"));
    }
    if len != 32 {
        return Err(JsValue::from_str("Incorrect private key length"));
    }

    let priv_key = parse_private_key(private_key_bytes)?;
    let signature = priv_key
        .calculate_signature(message, &mut rand::make_rng::<StdRng>())
        .map_err(map_err)?;

    let result = Uint8Array::new_with_length(signature.len() as u32);
    result.copy_from(signature.as_ref());
    Ok(result)
}

#[wasm_bindgen(js_name = verifySignature)]
pub fn verify_signature(
    public_key_bytes: &[u8],
    message: &[u8],
    signature: &[u8],
) -> Result<bool, JsValue> {
    if signature.len() != 64 {
        return Err(JsValue::from_str("Invalid signature"));
    }
    let pub_len = public_key_bytes.len();
    if pub_len != 32 && pub_len != 33 {
        return Err(JsValue::from_str("Invalid public key"));
    }

    let pub_key = parse_public_key(public_key_bytes)?;

    Ok(pub_key.verify_signature(message, signature))
}

const LOW_25_BITS: u32 = (1 << 25) - 1;
const LOW_26_BITS: u32 = (1 << 26) - 1;
const LOW_25_U64: u64 = (1 << 25) - 1;
const LOW_26_U64: u64 = (1 << 26) - 1;

type Fe = [u32; 10];

const fn from_radix51(limbs: [u64; 5]) -> Fe {
    let mut out = [0u32; 10];
    let mut i = 0;
    while i < 5 {
        out[2 * i] = (limbs[i] & LOW_26_U64) as u32;
        out[2 * i + 1] = (limbs[i] >> 26) as u32;
        i += 1;
    }
    out
}

const FE_ZERO: Fe = [0; 10];
const FE_ONE: Fe = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
// 2 * d mod (2^255 - 19)
const EDWARDS_D2: Fe = from_radix51([
    1859910466990425,
    932731440258426,
    1072319116312658,
    1815898335770999,
    633789495995903,
]);
// 1 * B in AffineNiels (y+x, y-x) from curve25519-dalek (BSD-3-Clause),
// Copyright (c) 2016-2021 isis agora lovecruft and Henry de Valence, see licenses/curve25519-dalek.txt.
const BASE_Y_PLUS_X: Fe = from_radix51([
    3540182452943730,
    2497478415033846,
    2521227595762870,
    1462984067271729,
    2389212253076811,
]);
const BASE_Y_MINUS_X: Fe = from_radix51([
    62697248952638,
    204681361388450,
    631292143396476,
    338455783676468,
    1213667448819585,
]);
// (p + 1) / 2 = 2^254 - 9 mod (2^255 - 19)
const INV_2: Fe = from_radix51([
    (1 << 51) - 9,
    (1 << 51) - 1,
    (1 << 51) - 1,
    (1 << 51) - 1,
    (1 << 50) - 1,
]);

#[inline(always)]
fn fe_add(a: &Fe, b: &Fe) -> Fe {
    [
        a[0] + b[0],
        a[1] + b[1],
        a[2] + b[2],
        a[3] + b[3],
        a[4] + b[4],
        a[5] + b[5],
        a[6] + b[6],
        a[7] + b[7],
        a[8] + b[8],
        a[9] + b[9],
    ]
}

#[inline(never)]
fn fe_reduce(mut h: Fe) -> Fe {
    let mut c: u64 = 0;
    for (i, limb) in h.iter_mut().enumerate() {
        let v = (*limb as u64) + c;
        if i.is_multiple_of(2) {
            *limb = (v & LOW_26_U64) as u32;
            c = v >> 26;
        } else {
            *limb = (v & LOW_25_U64) as u32;
            c = v >> 25;
        }
    }
    let h0 = (h[0] as u64) + 19 * c;
    h[0] = (h0 & LOW_26_U64) as u32;
    h[1] += (h0 >> 26) as u32;
    h
}

#[inline(always)]
fn fe_sub(a: &Fe, b: &Fe) -> Fe {
    // Add 2*p for inputs where b < 2*p (outputs from fe_mul).
    const P2_0: u32 = ((1u32 << 26) - 19) * 2;
    const P2_EVEN: u32 = LOW_26_BITS * 2;
    const P2_ODD: u32 = LOW_25_BITS * 2;
    [
        (a[0] + P2_0) - b[0],
        (a[1] + P2_ODD) - b[1],
        (a[2] + P2_EVEN) - b[2],
        (a[3] + P2_ODD) - b[3],
        (a[4] + P2_EVEN) - b[4],
        (a[5] + P2_ODD) - b[5],
        (a[6] + P2_EVEN) - b[6],
        (a[7] + P2_ODD) - b[7],
        (a[8] + P2_EVEN) - b[8],
        (a[9] + P2_ODD) - b[9],
    ]
}

#[inline(always)]
fn fe_sub4(a: &Fe, b: &Fe) -> Fe {
    // Add 4*p for inputs where b can be up to 4*p (e.g. sum/diff of limbs).
    const P4_0: u32 = ((1u32 << 26) - 19) * 4;
    const P4_EVEN: u32 = LOW_26_BITS * 4;
    const P4_ODD: u32 = LOW_25_BITS * 4;
    [
        (a[0] + P4_0) - b[0],
        (a[1] + P4_ODD) - b[1],
        (a[2] + P4_EVEN) - b[2],
        (a[3] + P4_ODD) - b[3],
        (a[4] + P4_EVEN) - b[4],
        (a[5] + P4_ODD) - b[5],
        (a[6] + P4_EVEN) - b[6],
        (a[7] + P4_ODD) - b[7],
        (a[8] + P4_EVEN) - b[8],
        (a[9] + P4_ODD) - b[9],
    ]
}

#[inline(always)]
fn fe_neg(a: &Fe) -> Fe {
    fe_sub(&FE_ZERO, a)
}

#[inline(always)]
fn m(x: u32, y: u32) -> u64 {
    (x as u64) * (y as u64)
}

#[inline(always)]
fn m64(x: u32, y: u64) -> u64 {
    (x as u64) * y
}

#[inline(never)]
fn fe_mul(a: &Fe, b: &Fe) -> Fe {
    let a0 = a[0];
    let a1 = a[1];
    let a2 = a[2];
    let a3 = a[3];
    let a4 = a[4];
    let a5 = a[5];
    let a6 = a[6];
    let a7 = a[7];
    let a8 = a[8];
    let a9 = a[9];

    let a1_2 = a1 * 2;
    let a3_2 = a3 * 2;
    let a5_2 = a5 * 2;
    let a7_2 = a7 * 2;
    let a9_2 = a9 * 2;

    let b0 = b[0];
    let b1 = b[1];
    let b2 = b[2];
    let b3 = b[3];
    let b4 = b[4];
    let b5 = b[5];
    let b6 = b[6];
    let b7 = b[7];
    let b8 = b[8];
    let b9 = b[9];

    let b1_19 = (b1 as u64) * 19;
    let b2_19 = (b2 as u64) * 19;
    let b3_19 = (b3 as u64) * 19;
    let b4_19 = (b4 as u64) * 19;
    let b5_19 = (b5 as u64) * 19;
    let b6_19 = (b6 as u64) * 19;
    let b7_19 = (b7 as u64) * 19;
    let b8_19 = (b8 as u64) * 19;
    let b9_19 = (b9 as u64) * 19;

    let mut h0 = m(a0, b0)
        + m64(a1_2, b9_19)
        + m64(a2, b8_19)
        + m64(a3_2, b7_19)
        + m64(a4, b6_19)
        + m64(a5_2, b5_19)
        + m64(a6, b4_19)
        + m64(a7_2, b3_19)
        + m64(a8, b2_19)
        + m64(a9_2, b1_19);
    let mut h1 = m(a0, b1)
        + m(a1, b0)
        + m64(a2, b9_19)
        + m64(a3, b8_19)
        + m64(a4, b7_19)
        + m64(a5, b6_19)
        + m64(a6, b5_19)
        + m64(a7, b4_19)
        + m64(a8, b3_19)
        + m64(a9, b2_19);
    let mut h2 = m(a0, b2)
        + m(a1_2, b1)
        + m(a2, b0)
        + m64(a3_2, b9_19)
        + m64(a4, b8_19)
        + m64(a5_2, b7_19)
        + m64(a6, b6_19)
        + m64(a7_2, b5_19)
        + m64(a8, b4_19)
        + m64(a9_2, b3_19);
    let mut h3 = m(a0, b3)
        + m(a1, b2)
        + m(a2, b1)
        + m(a3, b0)
        + m64(a4, b9_19)
        + m64(a5, b8_19)
        + m64(a6, b7_19)
        + m64(a7, b6_19)
        + m64(a8, b5_19)
        + m64(a9, b4_19);
    let mut h4 = m(a0, b4)
        + m(a1_2, b3)
        + m(a2, b2)
        + m(a3_2, b1)
        + m(a4, b0)
        + m64(a5_2, b9_19)
        + m64(a6, b8_19)
        + m64(a7_2, b7_19)
        + m64(a8, b6_19)
        + m64(a9_2, b5_19);
    let mut h5 = m(a0, b5)
        + m(a1, b4)
        + m(a2, b3)
        + m(a3, b2)
        + m(a4, b1)
        + m(a5, b0)
        + m64(a6, b9_19)
        + m64(a7, b8_19)
        + m64(a8, b7_19)
        + m64(a9, b6_19);
    let mut h6 = m(a0, b6)
        + m(a1_2, b5)
        + m(a2, b4)
        + m(a3_2, b3)
        + m(a4, b2)
        + m(a5_2, b1)
        + m(a6, b0)
        + m64(a7_2, b9_19)
        + m64(a8, b8_19)
        + m64(a9_2, b7_19);
    let mut h7 = m(a0, b7)
        + m(a1, b6)
        + m(a2, b5)
        + m(a3, b4)
        + m(a4, b3)
        + m(a5, b2)
        + m(a6, b1)
        + m(a7, b0)
        + m64(a8, b9_19)
        + m64(a9, b8_19);
    let mut h8 = m(a0, b8)
        + m(a1_2, b7)
        + m(a2, b6)
        + m(a3_2, b5)
        + m(a4, b4)
        + m(a5_2, b3)
        + m(a6, b2)
        + m(a7_2, b1)
        + m(a8, b0)
        + m64(a9_2, b9_19);
    let mut h9 = m(a0, b9)
        + m(a1, b8)
        + m(a2, b7)
        + m(a3, b6)
        + m(a4, b5)
        + m(a5, b4)
        + m(a6, b3)
        + m(a7, b2)
        + m(a8, b1)
        + m(a9, b0);

    h1 += h0 >> 26;
    h0 &= LOW_26_U64;
    h2 += h1 >> 25;
    h1 &= LOW_25_U64;
    h3 += h2 >> 26;
    h2 &= LOW_26_U64;
    h4 += h3 >> 25;
    h3 &= LOW_25_U64;
    h5 += h4 >> 26;
    h4 &= LOW_26_U64;
    h6 += h5 >> 25;
    h5 &= LOW_25_U64;
    h7 += h6 >> 26;
    h6 &= LOW_26_U64;
    h8 += h7 >> 25;
    h7 &= LOW_25_U64;
    h9 += h8 >> 26;
    h8 &= LOW_26_U64;
    h0 += (h9 >> 25) * 19;
    h9 &= LOW_25_U64;
    h1 += h0 >> 26;
    h0 &= LOW_26_U64;

    [
        h0 as u32, h1 as u32, h2 as u32, h3 as u32, h4 as u32, h5 as u32, h6 as u32, h7 as u32,
        h8 as u32, h9 as u32,
    ]
}

#[inline(never)]
fn fe_sq(a: &Fe) -> Fe {
    let a0 = a[0];
    let a1 = a[1];
    let a2 = a[2];
    let a3 = a[3];
    let a4 = a[4];
    let a5 = a[5];
    let a6 = a[6];
    let a7 = a[7];
    let a8 = a[8];
    let a9 = a[9];

    let a0_2 = a0 * 2;
    let a1_2 = a1 * 2;
    let a2_2 = a2 * 2;
    let a3_2 = a3 * 2;
    let a4_2 = a4 * 2;
    let a5_2 = a5 * 2;
    let a6_2 = a6 * 2;
    let a7_2 = a7 * 2;
    let a8_2 = a8 * 2;
    let a9_2 = a9 * 2;

    let a5_19 = a5 * 19;
    let a6_19 = a6 * 19;
    let a7_19 = a7 * 19;
    let a8_19 = a8 * 19;
    let a9_19 = a9 * 19;

    let mut h0 = m(a0, a0)
        + 2 * m(a1_2, a9_19)
        + m(a2_2, a8_19)
        + 2 * m(a3_2, a7_19)
        + m(a4_2, a6_19)
        + m(a5_2, a5_19);
    let mut h1 = m(a0_2, a1) + m(a2_2, a9_19) + m(a3_2, a8_19) + m(a4_2, a7_19) + m(a5_2, a6_19);
    let mut h2 = m(a0_2, a2)
        + m(a1_2, a1)
        + 2 * m(a3_2, a9_19)
        + m(a4_2, a8_19)
        + 2 * m(a5_2, a7_19)
        + m(a6, a6_19);
    let mut h3 = m(a0_2, a3) + m(a1_2, a2) + m(a4_2, a9_19) + m(a5_2, a8_19) + m(a6_2, a7_19);
    let mut h4 = m(a0_2, a4)
        + m(a1_2, a3_2)
        + m(a2, a2)
        + 2 * m(a5_2, a9_19)
        + m(a6_2, a8_19)
        + m(a7_2, a7_19);
    let mut h5 = m(a0_2, a5) + m(a1_2, a4) + m(a2_2, a3) + m(a6_2, a9_19) + m(a7_2, a8_19);
    let mut h6 =
        m(a0_2, a6) + m(a1_2, a5_2) + m(a2_2, a4) + m(a3_2, a3) + 2 * m(a7_2, a9_19) + m(a8, a8_19);
    let mut h7 = m(a0_2, a7) + m(a1_2, a6) + m(a2_2, a5) + m(a3_2, a4) + m(a8_2, a9_19);
    let mut h8 =
        m(a0_2, a8) + m(a1_2, a7_2) + m(a2_2, a6) + m(a3_2, a5_2) + m(a4, a4) + m(a9_2, a9_19);
    let mut h9 = m(a0_2, a9) + m(a1_2, a8) + m(a2_2, a7) + m(a3_2, a6) + m(a4_2, a5);

    h1 += h0 >> 26;
    h0 &= LOW_26_U64;
    h2 += h1 >> 25;
    h1 &= LOW_25_U64;
    h3 += h2 >> 26;
    h2 &= LOW_26_U64;
    h4 += h3 >> 25;
    h3 &= LOW_25_U64;
    h5 += h4 >> 26;
    h4 &= LOW_26_U64;
    h6 += h5 >> 25;
    h5 &= LOW_25_U64;
    h7 += h6 >> 26;
    h6 &= LOW_26_U64;
    h8 += h7 >> 25;
    h7 &= LOW_25_U64;
    h9 += h8 >> 26;
    h8 &= LOW_26_U64;
    h0 += (h9 >> 25) * 19;
    h9 &= LOW_25_U64;
    h1 += h0 >> 26;
    h0 &= LOW_26_U64;

    [
        h0 as u32, h1 as u32, h2 as u32, h3 as u32, h4 as u32, h5 as u32, h6 as u32, h7 as u32,
        h8 as u32, h9 as u32,
    ]
}

#[inline(never)]
fn fe_pow2k(mut a: Fe, k: u32) -> Fe {
    for _ in 0..k {
        a = fe_sq(&a);
    }
    a
}

#[inline(never)]
fn fe_invert(z: &Fe) -> Fe {
    let t0 = fe_sq(z);
    let t1 = fe_sq(&fe_sq(&t0));
    let t1 = fe_mul(z, &t1);
    let t0 = fe_mul(&t0, &t1);
    let t2 = fe_sq(&t0);
    let t1 = fe_mul(&t1, &t2);
    let t2 = fe_pow2k(t1, 5);
    let t1 = fe_mul(&t2, &t1);
    let t2 = fe_pow2k(t1, 10);
    let t2 = fe_mul(&t2, &t1);
    let t3 = fe_pow2k(t2, 20);
    let t2 = fe_mul(&t3, &t2);
    let t2 = fe_pow2k(t2, 10);
    let t1 = fe_mul(&t2, &t1);
    let t2 = fe_pow2k(t1, 50);
    let t2 = fe_mul(&t2, &t1);
    let t3 = fe_pow2k(t2, 100);
    let t2 = fe_mul(&t3, &t2);
    let t2 = fe_pow2k(t2, 50);
    let t1 = fe_mul(&t2, &t1);
    let t1 = fe_pow2k(t1, 5);
    fe_mul(&t1, &t0)
}

#[inline(never)]
fn fe_to_bytes(a: &Fe) -> [u8; 32] {
    let mut h = fe_reduce(*a);
    let mut q = (h[0] + 19) >> 26;
    q = (h[1] + q) >> 25;
    q = (h[2] + q) >> 26;
    q = (h[3] + q) >> 25;
    q = (h[4] + q) >> 26;
    q = (h[5] + q) >> 25;
    q = (h[6] + q) >> 26;
    q = (h[7] + q) >> 25;
    q = (h[8] + q) >> 26;
    q = (h[9] + q) >> 25;

    let mut c = (h[0] as u64) + 19 * (q as u64);
    h[0] = (c & LOW_26_U64) as u32;
    c >>= 26;
    for (i, limb) in h.iter_mut().enumerate().skip(1) {
        let v = (*limb as u64) + c;
        if i.is_multiple_of(2) {
            *limb = (v & LOW_26_U64) as u32;
            c = v >> 26;
        } else {
            *limb = (v & LOW_25_U64) as u32;
            c = v >> 25;
        }
    }
    h[9] &= LOW_25_BITS;

    let mut s = [0u8; 32];
    s[0] = h[0] as u8;
    s[1] = (h[0] >> 8) as u8;
    s[2] = (h[0] >> 16) as u8;
    s[3] = ((h[0] >> 24) | (h[1] << 2)) as u8;
    s[4] = (h[1] >> 6) as u8;
    s[5] = (h[1] >> 14) as u8;
    s[6] = ((h[1] >> 22) | (h[2] << 3)) as u8;
    s[7] = (h[2] >> 5) as u8;
    s[8] = (h[2] >> 13) as u8;
    s[9] = ((h[2] >> 21) | (h[3] << 5)) as u8;
    s[10] = (h[3] >> 3) as u8;
    s[11] = (h[3] >> 11) as u8;
    s[12] = ((h[3] >> 19) | (h[4] << 6)) as u8;
    s[13] = (h[4] >> 2) as u8;
    s[14] = (h[4] >> 10) as u8;
    s[15] = (h[4] >> 18) as u8;
    s[16] = h[5] as u8;
    s[17] = (h[5] >> 8) as u8;
    s[18] = (h[5] >> 16) as u8;
    s[19] = ((h[5] >> 24) | (h[6] << 1)) as u8;
    s[20] = (h[6] >> 7) as u8;
    s[21] = (h[6] >> 15) as u8;
    s[22] = ((h[6] >> 23) | (h[7] << 3)) as u8;
    s[23] = (h[7] >> 5) as u8;
    s[24] = (h[7] >> 13) as u8;
    s[25] = ((h[7] >> 21) | (h[8] << 4)) as u8;
    s[26] = (h[8] >> 4) as u8;
    s[27] = (h[8] >> 12) as u8;
    s[28] = ((h[8] >> 20) | (h[9] << 6)) as u8;
    s[29] = (h[9] >> 2) as u8;
    s[30] = (h[9] >> 10) as u8;
    s[31] = (h[9] >> 18) as u8;
    s
}

#[derive(Copy, Clone)]
struct AffineNiels {
    y_plus_x: Fe,
    y_minus_x: Fe,
    xy2d: Fe,
}

impl AffineNiels {
    const IDENTITY: Self = Self {
        y_plus_x: FE_ONE,
        y_minus_x: FE_ONE,
        xy2d: FE_ZERO,
    };
}

#[derive(Copy, Clone)]
struct ExtPoint {
    x: Fe,
    y: Fe,
    z: Fe,
    t: Fe,
}

impl ExtPoint {
    const IDENTITY: Self = Self {
        x: FE_ZERO,
        y: FE_ONE,
        z: FE_ONE,
        t: FE_ZERO,
    };

    #[inline(never)]
    fn add_niels_completed(&self, q: &AffineNiels) -> CompletedPoint {
        let y_plus_x = fe_add(&self.y, &self.x);
        let y_minus_x = fe_sub(&self.y, &self.x);
        let pp = fe_mul(&y_plus_x, &q.y_plus_x);
        let mm = fe_mul(&y_minus_x, &q.y_minus_x);
        let txy2d = fe_mul(&self.t, &q.xy2d);
        let z2 = fe_add(&self.z, &self.z);
        CompletedPoint {
            x: fe_sub(&pp, &mm),
            y: fe_add(&pp, &mm),
            z: fe_add(&z2, &txy2d),
            t: fe_sub(&z2, &txy2d),
        }
    }

    #[inline(never)]
    fn add_ext(&self, other: &ExtPoint) -> ExtPoint {
        let y_plus_x1 = fe_add(&self.y, &self.x);
        let y_minus_x1 = fe_sub(&self.y, &self.x);
        let y_plus_x2 = fe_add(&other.y, &other.x);
        let y_minus_x2 = fe_sub(&other.y, &other.x);
        let pp = fe_mul(&y_plus_x1, &y_plus_x2);
        let mm = fe_mul(&y_minus_x1, &y_minus_x2);
        let t2d = fe_mul(&fe_mul(&self.t, &other.t), &EDWARDS_D2);
        let zz = fe_mul(&self.z, &other.z);
        let z2 = fe_add(&zz, &zz);
        CompletedPoint {
            x: fe_sub(&pp, &mm),
            y: fe_add(&pp, &mm),
            z: fe_add(&z2, &t2d),
            t: fe_sub(&z2, &t2d),
        }
        .to_extended()
    }

    #[inline(always)]
    fn double(&self) -> ExtPoint {
        ProjPoint {
            x: self.x,
            y: self.y,
            z: self.z,
        }
        .double()
        .to_extended()
    }
}

#[derive(Copy, Clone)]
struct ProjPoint {
    x: Fe,
    y: Fe,
    z: Fe,
}

impl ProjPoint {
    #[inline(never)]
    fn double(&self) -> CompletedPoint {
        let xx = fe_sq(&self.x);
        let yy = fe_sq(&self.y);
        let zz = fe_sq(&self.z);
        let zz2 = fe_add(&zz, &zz);
        let x_plus_y = fe_add(&self.x, &self.y);
        let x_plus_y_sq = fe_sq(&x_plus_y);
        let g = fe_add(&yy, &xx);
        let f = fe_sub(&yy, &xx);
        CompletedPoint {
            x: fe_sub4(&x_plus_y_sq, &g),
            y: g,
            z: f,
            t: fe_sub4(&zz2, &f),
        }
    }
}

#[derive(Copy, Clone)]
struct CompletedPoint {
    x: Fe,
    y: Fe,
    z: Fe,
    t: Fe,
}

impl CompletedPoint {
    #[inline(always)]
    fn to_projective(self) -> ProjPoint {
        ProjPoint {
            x: fe_mul(&self.x, &self.t),
            y: fe_mul(&self.y, &self.z),
            z: fe_mul(&self.z, &self.t),
        }
    }

    #[inline(always)]
    fn to_extended(self) -> ExtPoint {
        ExtPoint {
            x: fe_mul(&self.x, &self.t),
            y: fe_mul(&self.y, &self.z),
            z: fe_mul(&self.z, &self.t),
            t: fe_mul(&self.x, &self.y),
        }
    }
}

type SigningBasepointTable = [[AffineNiels; 8]; 16];

#[inline(never)]
fn build_signing_basepoint_table() -> Box<SigningBasepointTable> {
    let bx = fe_mul(&fe_sub(&BASE_Y_PLUS_X, &BASE_Y_MINUS_X), &INV_2);
    let by = fe_mul(&fe_add(&BASE_Y_PLUS_X, &BASE_Y_MINUS_X), &INV_2);
    let mut base = ExtPoint {
        x: bx,
        y: by,
        z: FE_ONE,
        t: fe_mul(&bx, &by),
    };

    let mut pts = [ExtPoint::IDENTITY; 128];
    for row in 0..16 {
        let mut cur = base;
        pts[row * 8] = cur;
        for col in 1..8 {
            cur = cur.add_ext(&base);
            pts[row * 8 + col] = cur;
        }
        if row + 1 < 16 {
            for _ in 0..16 {
                base = base.double();
            }
        }
    }

    // Batch-invert all 128 Z coordinates with a single field inversion.
    let mut prod = [FE_ONE; 128];
    prod[0] = pts[0].z;
    for i in 1..128 {
        prod[i] = fe_mul(&prod[i - 1], &pts[i].z);
    }
    let mut inv_all = fe_invert(&prod[127]);

    let mut table = vec![[AffineNiels::IDENTITY; 8]; 16];
    for i in (0..128).rev() {
        let z_inv = if i == 0 {
            inv_all
        } else {
            let zi = fe_mul(&inv_all, &prod[i - 1]);
            inv_all = fe_mul(&inv_all, &pts[i].z);
            zi
        };
        let x = fe_mul(&pts[i].x, &z_inv);
        let y = fe_mul(&pts[i].y, &z_inv);
        table[i / 8][i % 8] = AffineNiels {
            y_plus_x: fe_add(&y, &x),
            y_minus_x: fe_sub(&y, &x),
            xy2d: fe_mul(&fe_mul(&x, &y), &EDWARDS_D2),
        };
    }

    table
        .into_boxed_slice()
        .try_into()
        .ok()
        .expect("16 rows in signing basepoint table")
}

#[inline(always)]
fn fe_cond_assign(dst: &mut Fe, src: &Fe, choice: Choice) {
    for i in 0..10 {
        dst[i].conditional_assign(&src[i], choice);
    }
}

#[inline(never)]
fn select_signing_point(row: &[AffineNiels; 8], digit: i8) -> AffineNiels {
    let sign = ((digit >> 7) & 1) as u8;
    let mask = -(sign as i8);
    let abs_d = ((digit + mask) ^ mask) as u8;
    let mut pt = AffineNiels::IDENTITY;
    for (idx, entry) in row.iter().enumerate() {
        let eq = abs_d.ct_eq(&((idx + 1) as u8));
        fe_cond_assign(&mut pt.y_plus_x, &entry.y_plus_x, eq);
        fe_cond_assign(&mut pt.y_minus_x, &entry.y_minus_x, eq);
        fe_cond_assign(&mut pt.xy2d, &entry.xy2d, eq);
    }
    let neg_choice = Choice::from(sign);
    let neg = AffineNiels {
        y_plus_x: pt.y_minus_x,
        y_minus_x: pt.y_plus_x,
        xy2d: fe_neg(&pt.xy2d),
    };
    fe_cond_assign(&mut pt.y_plus_x, &neg.y_plus_x, neg_choice);
    fe_cond_assign(&mut pt.y_minus_x, &neg.y_minus_x, neg_choice);
    fe_cond_assign(&mut pt.xy2d, &neg.xy2d, neg_choice);
    pt
}

fn derive_signing_public_key(private_key_bytes: &[u8; 32]) -> [u8; 32] {
    static TABLE: OnceLock<Box<SigningBasepointTable>> = OnceLock::new();
    let table = TABLE.get_or_init(build_signing_basepoint_table);

    let mut clamped_bytes = Zeroizing::new(*private_key_bytes);
    clamped_bytes[0] &= 248;
    clamped_bytes[31] &= 127;
    clamped_bytes[31] |= 64;

    // Clamped scalars have bit 255 = 0 and bit 254 = 1, so the top nibble is in 4..=7
    // and stays in 4..=8 after signed radix-16 carry propagation (no mod-L reduction needed).
    let mut digits = Zeroizing::new([0i8; 64]);
    for i in 0..32 {
        digits[2 * i] = (clamped_bytes[i] & 15) as i8;
        digits[2 * i + 1] = (clamped_bytes[i] >> 4) as i8;
    }
    let mut carry: i8 = 0;
    for d in &mut digits[..63] {
        *d += carry;
        carry = (*d + 8) >> 4;
        *d -= carry << 4;
    }
    digits[63] += carry;

    let mut acc = ExtPoint::IDENTITY;
    for pass in (0..4).rev() {
        for (row_idx, row) in table.iter().enumerate() {
            let niels = select_signing_point(row, digits[4 * row_idx + pass]);
            acc = acc.add_niels_completed(&niels).to_extended();
        }
        if pass > 0 {
            let mut p = ProjPoint {
                x: acc.x,
                y: acc.y,
                z: acc.z,
            };
            p = p.double().to_projective();
            p = p.double().to_projective();
            p = p.double().to_projective();
            acc = p.double().to_extended();
        }
    }

    let z_inv = fe_invert(&acc.z);
    let x = fe_mul(&acc.x, &z_inv);
    let y = fe_mul(&acc.y, &z_inv);
    let mut out = fe_to_bytes(&y);
    out[31] |= (fe_to_bytes(&x)[0] & 1) << 7;
    out
}

#[wasm_bindgen(js_name = getPublicFromPrivateKey)]
pub fn get_public_from_private_key(private_key_bytes: &[u8]) -> Result<Uint8Array, JsValue> {
    let private_key_array: [u8; 32] = private_key_bytes
        .try_into()
        .map_err(|_| JsValue::from_str("Private key must be 32 bytes long"))?;

    let pub_key_bytes = derive_signing_public_key(&private_key_array);

    let mut pub_key_with_prefix = [0u8; 33];
    pub_key_with_prefix[0] = 0x05;
    pub_key_with_prefix[1..].copy_from_slice(&pub_key_bytes);

    let result = Uint8Array::new_with_length(33);
    result.copy_from(&pub_key_with_prefix);
    Ok(result)
}
