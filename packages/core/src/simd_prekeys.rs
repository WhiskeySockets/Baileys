// 4-way wasm32 SIMD fixed-base Curve25519 batch key generation.
// Field arithmetic and Edwards formulas derived from curve25519-dalek 5.0.0 (BSD-3-Clause),
// Copyright (c) 2016-2021 isis agora lovecruft and Henry de Valence.
// The license text is in licenses/curve25519-dalek.txt.
#![allow(non_snake_case)]

use core::arch::wasm32::*;
use core::sync::atomic::{Ordering, compiler_fence};
use zeroize::{Zeroize, Zeroizing};

const LOW_25_BITS_U64: u64 = (1 << 25) - 1;
const LOW_26_BITS_U64: u64 = (1 << 26) - 1;
const LOW_25_BITS_U32: u32 = (1 << 25) - 1;
const LOW_26_BITS_U32: u32 = (1 << 26) - 1;

type FeLimbs = [u32; 10];

const fn from_radix51(limbs: [u64; 5]) -> FeLimbs {
    let mut out = [0u32; 10];
    let mut i = 0;
    while i < 5 {
        out[2 * i] = (limbs[i] & LOW_26_BITS_U64) as u32;
        out[2 * i + 1] = (limbs[i] >> 26) as u32;
        i += 1;
    }
    out
}

const FE_ZERO: FeLimbs = [0; 10];
const FE_ONE: FeLimbs = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const EDWARDS_D2: FeLimbs = from_radix51([
    1859910466990425,
    932731440258426,
    1072319116312658,
    1815898335770999,
    633789495995903,
]);

// 1 * B in AffineNiels form (from wacore-libsignal / curve25519-dalek BASEPOINT_TABLE[0][0]).
const BASE_NIELS_Y_PLUS_X: FeLimbs = from_radix51([
    3540182452943730,
    2497478415033846,
    2521227595762870,
    1462984067271729,
    2389212253076811,
]);
const BASE_NIELS_Y_MINUS_X: FeLimbs = from_radix51([
    62697248952638,
    204681361388450,
    631292143396476,
    338455783676468,
    1213667448819585,
]);

#[derive(Copy, Clone)]
pub(crate) struct AffineNiels {
    y_plus_x: FeLimbs,
    y_minus_x: FeLimbs,
    xy2d: FeLimbs,
}

#[inline(never)]
fn fe_to_bytes(mut h: FeLimbs) -> [u8; 32] {
    // Carry propagate once before canonical reduction mod 2^255 - 19.
    let mut c: u64 = 0;
    for (i, limb) in h.iter_mut().enumerate() {
        let v = (*limb as u64) + c;
        if i.is_multiple_of(2) {
            *limb = (v & LOW_26_BITS_U64) as u32;
            c = v >> 26;
        } else {
            *limb = (v & LOW_25_BITS_U64) as u32;
            c = v >> 25;
        }
    }
    let mut h0 = (h[0] as u64) + 19 * c;
    h[0] = (h0 & LOW_26_BITS_U64) as u32;
    h[1] += (h0 >> 26) as u32;

    // q = floor((h + 19) / 2^255)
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

    h0 = (h[0] as u64) + 19 * (q as u64);
    h[0] = (h0 & LOW_26_BITS_U64) as u32;
    c = h0 >> 26;
    for (i, limb) in h.iter_mut().enumerate().skip(1) {
        let v = (*limb as u64) + c;
        if i.is_multiple_of(2) {
            *limb = (v & LOW_26_BITS_U64) as u32;
            c = v >> 26;
        } else {
            *limb = (v & LOW_25_BITS_U64) as u32;
            c = v >> 25;
        }
    }
    h[9] &= LOW_25_BITS_U32;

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

/// 4 field elements packed in parallel across the 4 u32 lanes of 10 v128 registers.
#[derive(Copy, Clone)]
struct Fe4([v128; 10]);

impl Zeroize for Fe4 {
    fn zeroize(&mut self) {
        let zero = u32x4_splat(0);
        for lane in &mut self.0 {
            // SAFETY: `lane` is a valid, aligned mutable reference to a `v128`.
            unsafe { core::ptr::write_volatile(lane, zero) };
        }
        compiler_fence(Ordering::SeqCst);
    }
}

#[inline(always)]
fn reduce_u64x2(mut z: [v128; 10]) -> [v128; 10] {
    let m25 = u64x2_splat(LOW_25_BITS_U64);
    let m26 = u64x2_splat(LOW_26_BITS_U64);
    let c19 = u64x2_splat(19);

    macro_rules! carry_even {
        ($i:expr) => {
            z[$i + 1] = u64x2_add(z[$i + 1], u64x2_shr(z[$i], 26));
            z[$i] = v128_and(z[$i], m26);
        };
    }
    macro_rules! carry_odd {
        ($i:expr) => {
            z[$i + 1] = u64x2_add(z[$i + 1], u64x2_shr(z[$i], 25));
            z[$i] = v128_and(z[$i], m25);
        };
    }

    carry_even!(0);
    carry_even!(4);
    carry_odd!(1);
    carry_odd!(5);
    carry_even!(2);
    carry_even!(6);
    carry_odd!(3);
    carry_odd!(7);
    carry_even!(4);
    carry_even!(8);

    z[0] = u64x2_add(z[0], u64x2_mul(u64x2_shr(z[9], 25), c19));
    z[9] = v128_and(z[9], m25);
    carry_even!(0);
    z
}

#[inline(always)]
fn pack_lo_hi(lo: [v128; 10], hi: [v128; 10]) -> Fe4 {
    Fe4([
        i32x4_shuffle::<0, 2, 4, 6>(lo[0], hi[0]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[1], hi[1]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[2], hi[2]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[3], hi[3]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[4], hi[4]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[5], hi[5]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[6], hi[6]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[7], hi[7]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[8], hi[8]),
        i32x4_shuffle::<0, 2, 4, 6>(lo[9], hi[9]),
    ])
}

impl Fe4 {
    #[inline(always)]
    fn zero() -> Self {
        let z = u32x4_splat(0);
        Fe4([z; 10])
    }

    #[inline(always)]
    fn one() -> Self {
        let z = u32x4_splat(0);
        Fe4([u32x4_splat(1), z, z, z, z, z, z, z, z, z])
    }

    #[inline(always)]
    fn splat(fe: &FeLimbs) -> Self {
        Fe4([
            u32x4_splat(fe[0]),
            u32x4_splat(fe[1]),
            u32x4_splat(fe[2]),
            u32x4_splat(fe[3]),
            u32x4_splat(fe[4]),
            u32x4_splat(fe[5]),
            u32x4_splat(fe[6]),
            u32x4_splat(fe[7]),
            u32x4_splat(fe[8]),
            u32x4_splat(fe[9]),
        ])
    }

    #[inline(always)]
    fn add(&self, rhs: &Self) -> Self {
        Fe4([
            u32x4_add(self.0[0], rhs.0[0]),
            u32x4_add(self.0[1], rhs.0[1]),
            u32x4_add(self.0[2], rhs.0[2]),
            u32x4_add(self.0[3], rhs.0[3]),
            u32x4_add(self.0[4], rhs.0[4]),
            u32x4_add(self.0[5], rhs.0[5]),
            u32x4_add(self.0[6], rhs.0[6]),
            u32x4_add(self.0[7], rhs.0[7]),
            u32x4_add(self.0[8], rhs.0[8]),
            u32x4_add(self.0[9], rhs.0[9]),
        ])
    }

    #[inline(always)]
    fn reduce_u32(mut h: [v128; 10]) -> Self {
        let m26 = u32x4_splat(LOW_26_BITS_U32);
        let m25 = u32x4_splat(LOW_25_BITS_U32);
        let c19 = u32x4_splat(19);
        macro_rules! ce {
            ($i:expr) => {
                h[$i + 1] = u32x4_add(h[$i + 1], u32x4_shr(h[$i], 26));
                h[$i] = v128_and(h[$i], m26);
            };
        }
        macro_rules! co {
            ($i:expr) => {
                h[$i + 1] = u32x4_add(h[$i + 1], u32x4_shr(h[$i], 25));
                h[$i] = v128_and(h[$i], m25);
            };
        }
        ce!(0);
        ce!(4);
        co!(1);
        co!(5);
        ce!(2);
        ce!(6);
        co!(3);
        co!(7);
        ce!(4);
        ce!(8);
        h[0] = u32x4_add(h[0], i32x4_mul(u32x4_shr(h[9], 25), c19));
        h[9] = v128_and(h[9], m25);
        ce!(0);
        Fe4(h)
    }

    #[inline(never)]
    fn sub(&self, rhs: &Self) -> Self {
        let p0 = u32x4_splat(0x3ffffed << 4);
        let pe = u32x4_splat(0x3ffffff << 4);
        let po = u32x4_splat(0x1ffffff << 4);
        Self::reduce_u32([
            u32x4_sub(u32x4_add(self.0[0], p0), rhs.0[0]),
            u32x4_sub(u32x4_add(self.0[1], po), rhs.0[1]),
            u32x4_sub(u32x4_add(self.0[2], pe), rhs.0[2]),
            u32x4_sub(u32x4_add(self.0[3], po), rhs.0[3]),
            u32x4_sub(u32x4_add(self.0[4], pe), rhs.0[4]),
            u32x4_sub(u32x4_add(self.0[5], po), rhs.0[5]),
            u32x4_sub(u32x4_add(self.0[6], pe), rhs.0[6]),
            u32x4_sub(u32x4_add(self.0[7], po), rhs.0[7]),
            u32x4_sub(u32x4_add(self.0[8], pe), rhs.0[8]),
            u32x4_sub(u32x4_add(self.0[9], po), rhs.0[9]),
        ])
    }

    #[inline(always)]
    fn neg(&self) -> Self {
        let p0 = u32x4_splat(0x3ffffed << 1);
        let pe = u32x4_splat(0x3ffffff << 1);
        let po = u32x4_splat(0x1ffffff << 1);
        Self::reduce_u32([
            u32x4_sub(p0, self.0[0]),
            u32x4_sub(po, self.0[1]),
            u32x4_sub(pe, self.0[2]),
            u32x4_sub(po, self.0[3]),
            u32x4_sub(pe, self.0[4]),
            u32x4_sub(po, self.0[5]),
            u32x4_sub(pe, self.0[6]),
            u32x4_sub(po, self.0[7]),
            u32x4_sub(pe, self.0[8]),
            u32x4_sub(po, self.0[9]),
        ])
    }

    #[inline(always)]
    fn select(if_true: &Self, if_false: &Self, mask: v128) -> Self {
        Fe4([
            v128_bitselect(if_true.0[0], if_false.0[0], mask),
            v128_bitselect(if_true.0[1], if_false.0[1], mask),
            v128_bitselect(if_true.0[2], if_false.0[2], mask),
            v128_bitselect(if_true.0[3], if_false.0[3], mask),
            v128_bitselect(if_true.0[4], if_false.0[4], mask),
            v128_bitselect(if_true.0[5], if_false.0[5], mask),
            v128_bitselect(if_true.0[6], if_false.0[6], mask),
            v128_bitselect(if_true.0[7], if_false.0[7], mask),
            v128_bitselect(if_true.0[8], if_false.0[8], mask),
            v128_bitselect(if_true.0[9], if_false.0[9], mask),
        ])
    }

    // Keep Fe4::mul out-of-line so wasm-opt does not inline it into a single huge function
    // (which inflates simd.wasm and slows first-call WASM JIT compilation in JSC/Bun).
    #[inline(never)]
    fn mul(&self, rhs: &Self) -> Self {
        let x = &self.0;
        let y = &rhs.0;
        let c19 = u32x4_splat(19);
        let y1_19 = i32x4_mul(y[1], c19);
        let y2_19 = i32x4_mul(y[2], c19);
        let y3_19 = i32x4_mul(y[3], c19);
        let y4_19 = i32x4_mul(y[4], c19);
        let y5_19 = i32x4_mul(y[5], c19);
        let y6_19 = i32x4_mul(y[6], c19);
        let y7_19 = i32x4_mul(y[7], c19);
        let y8_19 = i32x4_mul(y[8], c19);
        let y9_19 = i32x4_mul(y[9], c19);

        let x1_2 = u32x4_add(x[1], x[1]);
        let x3_2 = u32x4_add(x[3], x[3]);
        let x5_2 = u32x4_add(x[5], x[5]);
        let x7_2 = u32x4_add(x[7], x[7]);
        let x9_2 = u32x4_add(x[9], x[9]);

        macro_rules! mul_half {
            ($extmul:ident) => {{
                #[inline(always)]
                fn a(p: v128, q: v128) -> v128 {
                    u64x2_add(p, q)
                }
                #[inline(always)]
                fn m(p: v128, q: v128) -> v128 {
                    $extmul(p, q)
                }
                reduce_u64x2([
                    a(
                        a(
                            a(m(x[0], y[0]), m(x1_2, y9_19)),
                            a(m(x[2], y8_19), m(x3_2, y7_19)),
                        ),
                        a(
                            a(m(x[4], y6_19), m(x5_2, y5_19)),
                            a(
                                a(m(x[6], y4_19), m(x7_2, y3_19)),
                                a(m(x[8], y2_19), m(x9_2, y1_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[1]), m(x[1], y[0])),
                            a(m(x[2], y9_19), m(x[3], y8_19)),
                        ),
                        a(
                            a(m(x[4], y7_19), m(x[5], y6_19)),
                            a(
                                a(m(x[6], y5_19), m(x[7], y4_19)),
                                a(m(x[8], y3_19), m(x[9], y2_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[2]), m(x1_2, y[1])),
                            a(m(x[2], y[0]), m(x3_2, y9_19)),
                        ),
                        a(
                            a(m(x[4], y8_19), m(x5_2, y7_19)),
                            a(
                                a(m(x[6], y6_19), m(x7_2, y5_19)),
                                a(m(x[8], y4_19), m(x9_2, y3_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[3]), m(x[1], y[2])),
                            a(m(x[2], y[1]), m(x[3], y[0])),
                        ),
                        a(
                            a(m(x[4], y9_19), m(x[5], y8_19)),
                            a(
                                a(m(x[6], y7_19), m(x[7], y6_19)),
                                a(m(x[8], y5_19), m(x[9], y4_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[4]), m(x1_2, y[3])),
                            a(m(x[2], y[2]), m(x3_2, y[1])),
                        ),
                        a(
                            a(m(x[4], y[0]), m(x5_2, y9_19)),
                            a(
                                a(m(x[6], y8_19), m(x7_2, y7_19)),
                                a(m(x[8], y6_19), m(x9_2, y5_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[5]), m(x[1], y[4])),
                            a(m(x[2], y[3]), m(x[3], y[2])),
                        ),
                        a(
                            a(m(x[4], y[1]), m(x[5], y[0])),
                            a(
                                a(m(x[6], y9_19), m(x[7], y8_19)),
                                a(m(x[8], y7_19), m(x[9], y6_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[6]), m(x1_2, y[5])),
                            a(m(x[2], y[4]), m(x3_2, y[3])),
                        ),
                        a(
                            a(m(x[4], y[2]), m(x5_2, y[1])),
                            a(
                                a(m(x[6], y[0]), m(x7_2, y9_19)),
                                a(m(x[8], y8_19), m(x9_2, y7_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[7]), m(x[1], y[6])),
                            a(m(x[2], y[5]), m(x[3], y[4])),
                        ),
                        a(
                            a(m(x[4], y[3]), m(x[5], y[2])),
                            a(
                                a(m(x[6], y[1]), m(x[7], y[0])),
                                a(m(x[8], y9_19), m(x[9], y8_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[8]), m(x1_2, y[7])),
                            a(m(x[2], y[6]), m(x3_2, y[5])),
                        ),
                        a(
                            a(m(x[4], y[4]), m(x5_2, y[3])),
                            a(
                                a(m(x[6], y[2]), m(x7_2, y[1])),
                                a(m(x[8], y[0]), m(x9_2, y9_19)),
                            ),
                        ),
                    ),
                    a(
                        a(
                            a(m(x[0], y[9]), m(x[1], y[8])),
                            a(m(x[2], y[7]), m(x[3], y[6])),
                        ),
                        a(
                            a(m(x[4], y[5]), m(x[5], y[4])),
                            a(
                                a(m(x[6], y[3]), m(x[7], y[2])),
                                a(m(x[8], y[1]), m(x[9], y[0])),
                            ),
                        ),
                    ),
                ])
            }};
        }

        pack_lo_hi(
            mul_half!(u64x2_extmul_low_u32x4),
            mul_half!(u64x2_extmul_high_u32x4),
        )
    }

    #[inline(never)]
    fn square(&self) -> Self {
        let x = &self.0;
        let x0_2 = u32x4_add(x[0], x[0]);
        let x1_2 = u32x4_add(x[1], x[1]);
        let x2_2 = u32x4_add(x[2], x[2]);
        let x3_2 = u32x4_add(x[3], x[3]);
        let x4_2 = u32x4_add(x[4], x[4]);
        let x5_2 = u32x4_add(x[5], x[5]);
        let x6_2 = u32x4_add(x[6], x[6]);
        let x7_2 = u32x4_add(x[7], x[7]);
        let c19 = u32x4_splat(19);
        let x5_19 = i32x4_mul(x[5], c19);
        let x6_19 = i32x4_mul(x[6], c19);
        let x7_19 = i32x4_mul(x[7], c19);
        let x8_19 = i32x4_mul(x[8], c19);
        let x9_19 = i32x4_mul(x[9], c19);

        macro_rules! sq_half {
            ($extmul:ident) => {{
                #[inline(always)]
                fn a(p: v128, q: v128) -> v128 {
                    u64x2_add(p, q)
                }
                #[inline(always)]
                fn d(p: v128) -> v128 {
                    u64x2_add(p, p)
                }
                #[inline(always)]
                fn m(p: v128, q: v128) -> v128 {
                    $extmul(p, q)
                }
                reduce_u64x2([
                    a(
                        a(m(x[0], x[0]), a(m(x2_2, x8_19), m(x4_2, x6_19))),
                        d(a(m(x1_2, x9_19), a(m(x3_2, x7_19), m(x[5], x5_19)))),
                    ),
                    a(
                        a(m(x0_2, x[1]), a(m(x3_2, x8_19), m(x5_2, x6_19))),
                        d(a(m(x[2], x9_19), m(x[4], x7_19))),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[2]), m(x1_2, x[1])),
                            a(m(x4_2, x8_19), m(x[6], x6_19)),
                        ),
                        d(a(m(x3_2, x9_19), m(x5_2, x7_19))),
                    ),
                    a(
                        a(m(x0_2, x[3]), a(m(x1_2, x[2]), m(x5_2, x8_19))),
                        d(a(m(x[4], x9_19), m(x[6], x7_19))),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[4]), m(x1_2, x3_2)),
                            a(m(x[2], x[2]), m(x6_2, x8_19)),
                        ),
                        d(a(m(x5_2, x9_19), m(x[7], x7_19))),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[5]), m(x1_2, x[4])),
                            a(m(x2_2, x[3]), m(x7_2, x8_19)),
                        ),
                        d(m(x[6], x9_19)),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[6]), m(x1_2, x5_2)),
                            a(a(m(x2_2, x[4]), m(x3_2, x[3])), m(x[8], x8_19)),
                        ),
                        d(m(x7_2, x9_19)),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[7]), m(x1_2, x[6])),
                            a(m(x2_2, x[5]), m(x3_2, x[4])),
                        ),
                        d(m(x[8], x9_19)),
                    ),
                    a(
                        a(
                            a(m(x0_2, x[8]), m(x1_2, x7_2)),
                            a(a(m(x2_2, x[6]), m(x3_2, x5_2)), m(x[4], x[4])),
                        ),
                        d(m(x[9], x9_19)),
                    ),
                    a(
                        a(m(x0_2, x[9]), m(x1_2, x[8])),
                        a(a(m(x2_2, x[7]), m(x3_2, x[6])), m(x4_2, x[5])),
                    ),
                ])
            }};
        }

        pack_lo_hi(
            sq_half!(u64x2_extmul_low_u32x4),
            sq_half!(u64x2_extmul_high_u32x4),
        )
    }

    #[inline(never)]
    fn pow2k(&self, k: u32) -> Self {
        let mut z = self.square();
        for _ in 1..k {
            z = z.square();
        }
        z
    }

    #[inline(never)]
    fn invert(&self) -> Self {
        let t0 = self.square();
        let t1 = t0.square().square();
        let t2 = self.mul(&t1);
        let t3 = t0.mul(&t2);
        let t4 = t3.square();
        let t5 = t2.mul(&t4);
        let t6 = t5.pow2k(5);
        let t7 = t6.mul(&t5);
        let t8 = t7.pow2k(10);
        let t9 = t8.mul(&t7);
        let t10 = t9.pow2k(20);
        let t11 = t10.mul(&t9);
        let t12 = t11.pow2k(10);
        let t13 = t12.mul(&t7);
        let t14 = t13.pow2k(50);
        let t15 = t14.mul(&t13);
        let t16 = t15.pow2k(100);
        let t17 = t16.mul(&t15);
        let t18 = t17.pow2k(50);
        let t19 = t18.mul(&t13);
        t19.pow2k(5).mul(&t3)
    }

    #[inline(never)]
    fn extract_lane0(&self) -> FeLimbs {
        let mut out = FE_ZERO;
        for (i, slot) in out.iter_mut().enumerate() {
            *slot = u32x4_extract_lane::<0>(self.0[i]);
        }
        out
    }

    #[inline(never)]
    fn extract_lanes(&self) -> [FeLimbs; 4] {
        let mut out = [FE_ZERO; 4];
        for i in 0..10 {
            out[0][i] = u32x4_extract_lane::<0>(self.0[i]);
            out[1][i] = u32x4_extract_lane::<1>(self.0[i]);
            out[2][i] = u32x4_extract_lane::<2>(self.0[i]);
            out[3][i] = u32x4_extract_lane::<3>(self.0[i]);
        }
        out
    }
}

/// Extended twisted Edwards point using Fe4 (used for both 4-way scalar mul and 1-time table init).
#[derive(Copy, Clone)]
struct Ed4 {
    X: Fe4,
    Y: Fe4,
    Z: Fe4,
    T: Fe4,
}

impl Ed4 {
    #[inline(never)]
    fn double(&self) -> Self {
        let XX = self.X.square();
        let YY = self.Y.square();
        let ZZ = self.Z.square();
        let ZZ2 = ZZ.add(&ZZ);
        let X_plus_Y = self.X.add(&self.Y);
        let X_plus_Y_sq = X_plus_Y.square();
        let YY_plus_XX = YY.add(&XX);
        let YY_minus_XX = YY.sub(&XX);
        let cX = X_plus_Y_sq.sub(&YY_plus_XX);
        let cY = YY_plus_XX;
        let cZ = YY_minus_XX;
        let cT = ZZ2.sub(&YY_minus_XX);
        Ed4 {
            X: cX.mul(&cT),
            Y: cY.mul(&cZ),
            Z: cZ.mul(&cT),
            T: cX.mul(&cY),
        }
    }

    #[inline(never)]
    fn add_ext(&self, rhs: &Self, d2: &Fe4) -> Self {
        let A = self.Y.sub(&self.X).mul(&rhs.Y.sub(&rhs.X));
        let B = self.Y.add(&self.X).mul(&rhs.Y.add(&rhs.X));
        let C = self.T.mul(d2).mul(&rhs.T);
        let ZZ = self.Z.mul(&rhs.Z);
        let D = ZZ.add(&ZZ);
        let cX = B.sub(&A);
        let cY = B.add(&A);
        let cZ = D.add(&C);
        let cT = D.sub(&C);
        Ed4 {
            X: cX.mul(&cT),
            Y: cY.mul(&cZ),
            Z: cZ.mul(&cT),
            T: cX.mul(&cY),
        }
    }
}

// 16-row radix-16 basepoint table (16 * 8 * 120 = 15,360 bytes, half the 32-row table).
// Row k holds j * 2^(16*k) * B for j = 1..=8. Keep the public table and its
// construction buffers on the fixed WASM stack: growing linear memory is permanent.
pub(crate) type BasepointTable = [[AffineNiels; 8]; 16];

#[inline(never)]
pub(crate) fn build_basepoint_table() -> BasepointTable {
    let yp = Fe4::splat(&BASE_NIELS_Y_PLUS_X);
    let ym = Fe4::splat(&BASE_NIELS_Y_MINUS_X);
    let d2 = Fe4::splat(&EDWARDS_D2);
    let inv2 = Fe4::splat(&[2, 0, 0, 0, 0, 0, 0, 0, 0, 0]).invert();
    let bx = yp.sub(&ym).mul(&inv2);
    let by = yp.add(&ym).mul(&inv2);
    let mut base = Ed4 {
        X: bx,
        Y: by,
        Z: Fe4::one(),
        T: bx.mul(&by),
    };

    let mut pts = [base; 16 * 8];
    for row in pts.as_chunks_mut::<8>().0 {
        let mut cur = base;
        row[0] = cur;
        for point in &mut row[1..] {
            cur = cur.add_ext(&base, &d2);
            *point = cur;
        }
        for _ in 0..16 {
            base = base.double();
        }
    }

    // Batch-invert all 128 Z coordinates in one inversion using Fe4 lane 0.
    let mut prods = [Fe4::one(); 16 * 8];
    let mut acc = Fe4::one();
    for (i, p) in pts.iter().enumerate() {
        prods[i] = acc;
        acc = acc.mul(&p.Z);
    }
    let mut inv_acc = acc.invert();
    let mut table = [[AffineNiels {
        y_plus_x: FE_ONE,
        y_minus_x: FE_ONE,
        xy2d: FE_ZERO,
    }; 8]; 16];
    for i in (0..pts.len()).rev() {
        let inv_z = inv_acc.mul(&prods[i]);
        inv_acc = inv_acc.mul(&pts[i].Z);
        let x = pts[i].X.mul(&inv_z);
        let y = pts[i].Y.mul(&inv_z);
        let xy = x.mul(&y);
        table[i / 8][i % 8] = AffineNiels {
            y_plus_x: y.add(&x).extract_lane0(),
            y_minus_x: y.sub(&x).extract_lane0(),
            xy2d: xy.mul(&d2).extract_lane0(),
        };
    }
    table
}

#[inline(never)]
fn select_niels4(table: &[AffineNiels; 8], digits: [i8; 4]) -> (Fe4, Fe4, Fe4) {
    let d = i32x4(
        digits[0] as i32,
        digits[1] as i32,
        digits[2] as i32,
        digits[3] as i32,
    );
    let zero = i32x4_splat(0);
    let is_neg = i32x4_lt(d, zero);
    let abs_d = i32x4_abs(d);

    let mut yp = Fe4::one();
    let mut ym = Fe4::one();
    let mut xy2d = Fe4::zero();

    for j in 1..=8u32 {
        let mask = u32x4_eq(abs_d, u32x4_splat(j));
        let entry = &table[(j - 1) as usize];
        yp = Fe4::select(&Fe4::splat(&entry.y_plus_x), &yp, mask);
        ym = Fe4::select(&Fe4::splat(&entry.y_minus_x), &ym, mask);
        xy2d = Fe4::select(&Fe4::splat(&entry.xy2d), &xy2d, mask);
    }

    let final_yp = Fe4::select(&ym, &yp, is_neg);
    let final_ym = Fe4::select(&yp, &ym, is_neg);
    let final_xy2d = Fe4::select(&xy2d.neg(), &xy2d, is_neg);
    (final_yp, final_ym, final_xy2d)
}

#[inline(never)]
fn as_radix_16(bytes: &[u8; 32]) -> [i8; 64] {
    let mut output = [0i8; 64];
    for i in 0..32 {
        output[2 * i] = (bytes[i] & 15) as i8;
        output[2 * i + 1] = (bytes[i] >> 4) as i8;
    }
    for i in 0..63 {
        let carry = (output[i] + 8) >> 4;
        output[i] -= carry << 4;
        output[i + 1] += carry;
    }
    output
}

#[inline(never)]
fn mul_base_4(table: &BasepointTable, scalars: &[[u8; 32]; 4]) -> (Fe4, Fe4) {
    let d0 = Zeroizing::new(as_radix_16(&scalars[0]));
    let d1 = Zeroizing::new(as_radix_16(&scalars[1]));
    let d2 = Zeroizing::new(as_radix_16(&scalars[2]));
    let d3 = Zeroizing::new(as_radix_16(&scalars[3]));

    let mut acc = Ed4 {
        X: Fe4::zero(),
        Y: Fe4::one(),
        Z: Fe4::one(),
        T: Fe4::zero(),
    };

    // 4 passes (r = 3, 2, 1, 0) over the 16-row table with 4 doublings between passes.
    for r in (0..4).rev() {
        for (k, row) in table.iter().enumerate() {
            let idx = 4 * k + r;
            let (yp, ym, xy2d) = select_niels4(row, [d0[idx], d1[idx], d2[idx], d3[idx]]);
            let Y_plus_X = acc.Y.add(&acc.X);
            let Y_minus_X = acc.Y.sub(&acc.X);
            let PP = Y_plus_X.mul(&yp);
            let MM = Y_minus_X.mul(&ym);
            let Txy2d = acc.T.mul(&xy2d);
            let Z2 = acc.Z.add(&acc.Z);
            let cX = PP.sub(&MM);
            let cY = PP.add(&MM);
            let cZ = Z2.add(&Txy2d);
            let cT = Z2.sub(&Txy2d);
            acc.X = cX.mul(&cT);
            acc.Y = cY.mul(&cZ);
            acc.Z = cZ.mul(&cT);
            if r > 0 || k != 15 {
                acc.T = cX.mul(&cY);
            }
        }
        if r > 0 {
            for _ in 0..4 {
                acc = acc.double();
            }
        }
    }

    // Montgomery u = (Z + Y) / (Z - Y)
    (acc.Z.add(&acc.Y), acc.Z.sub(&acc.Y))
}

/// Expand the raw private bytes in the first half of the chunk into pairs.
/// Copy every input before writing output, including the first group.
pub(crate) fn generate_chunk_into(table: &BasepointTable, out: &mut [u8]) {
    let groups = out.len() / (4 * 64);
    debug_assert!((1..=7).contains(&groups) && out.len() == groups * 4 * 64);
    let mut privs = Zeroizing::new([[[0u8; 32]; 4]; 7]);
    for (g, chunk) in privs[..groups].iter_mut().enumerate() {
        for (lane, raw) in chunk.iter_mut().enumerate() {
            let start = (g * 4 + lane) * 32;
            raw.copy_from_slice(&out[start..start + 32]);
            raw[0] &= 248;
            raw[31] = (raw[31] & 127) | 64;
        }
    }

    let mut nums = Zeroizing::new([Fe4::zero(); 7]);
    let mut dens = Zeroizing::new([Fe4::zero(); 7]);
    for g in 0..groups {
        let (n, d) = mul_base_4(table, &privs[g]);
        nums[g] = n;
        dens[g] = d;
    }

    // Montgomery batch inversion across `groups` Fe4 values (1 single Fe4::invert for up to 28 keys).
    let mut prods = Zeroizing::new([Fe4::one(); 7]);
    let mut acc = Fe4::one();
    for g in 0..groups {
        prods[g] = acc;
        acc = acc.mul(&dens[g]);
    }
    let mut inv_acc = acc.invert();
    for g in (0..groups).rev() {
        let inv_d = inv_acc.mul(&prods[g]);
        inv_acc = inv_acc.mul(&dens[g]);
        let u = nums[g].mul(&inv_d);
        let lanes = u.extract_lanes();
        for lane in 0..4 {
            let idx = (g * 4 + lane) * 64;
            out[idx..idx + 32].copy_from_slice(&privs[g][lane]);
            out[idx + 32..idx + 64].copy_from_slice(&fe_to_bytes(lanes[lane]));
        }
    }
}
