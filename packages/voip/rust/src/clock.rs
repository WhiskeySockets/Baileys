//! wacore's clocks for wasm32.
//!
//! wasm32 has no clock of its own, so wacore asks the embedder for one. Without it, the wall clock
//! reads 0 (the Unix epoch) and the monotonic clock is derived from that, so it never advances.
//! The call engine's drive loop measures every deadline against the monotonic clock: playout,
//! the relay keepalive, RTCP reports and the audio watchdog never come due. Media still flows,
//! because sending and decoding are driven by packets, but decoded audio never leaves the jitter
//! buffer and the relay allocation is never refreshed.
//!
//! Registered when the module is instantiated, before anything reads a clock: the monotonic
//! provider is fixed on first use, so a later registration would be refused.

use wacore::time::{MonotonicProvider, TimeProvider, set_monotonic_provider, set_time_provider};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    /// `performance.now()`: milliseconds, sub-millisecond resolution, never goes backwards.
    /// Present in browsers, workers and Node 16+.
    #[wasm_bindgen(js_namespace = performance, js_name = now)]
    fn performance_now() -> f64;
}

struct DateClock;

impl TimeProvider for DateClock {
    fn now_millis(&self) -> i64 {
        js_sys::Date::now() as i64
    }
}

struct PerformanceClock;

impl MonotonicProvider for PerformanceClock {
    fn now_nanos(&self) -> u64 {
        (performance_now().max(0.0) * 1_000_000.0) as u64
    }
}

#[wasm_bindgen(start)]
fn install_clocks() {
    // Err only means a provider is already set, which is fine.
    let _ = set_time_provider(DateClock);
    let _ = set_monotonic_provider(PerformanceClock);
}
