//! WebAssembly bindings for whatsapp-rust's calling stack, driven by a Baileys socket.
//!
//! The TypeScript side passes a `VoipHost` object (packages/voip/src/host.ts). This crate turns it
//! into a whatsapp-rust `DirectCallHost` and `GroupCallHost`, a `MediaBackendHost` for the resident
//! media engine and a `RelayTransportProvider`, then exposes the host-driven call API
//! (`whatsapp_rust::voip::direct`: ingest, 1:1 and group calls, call links, every call control) to
//! JS. Signaling, call state, SRTP, RTP/RTCP, STUN, MLow and the group mixer all run in Rust.

// The bridge only exists on wasm32 (its host traits drop `Send` there). The Opus codec is plain
// Rust and also builds natively, so `cargo test --target <host>` runs its tests.
#[cfg(target_arch = "wasm32")]
mod call;
#[cfg(target_arch = "wasm32")]
mod clock;
#[cfg(target_arch = "wasm32")]
mod engine;
#[cfg(target_arch = "wasm32")]
mod host;
#[cfg(target_arch = "wasm32")]
mod js;
#[cfg(target_arch = "wasm32")]
mod logger;
#[cfg(target_arch = "wasm32")]
mod media;
mod opus;
#[cfg(target_arch = "wasm32")]
mod relay;
#[cfg(target_arch = "wasm32")]
mod runtime;
#[cfg(target_arch = "wasm32")]
mod wire;

#[cfg(target_arch = "wasm32")]
pub use call::VoipCall;
#[cfg(target_arch = "wasm32")]
pub use engine::VoipEngine;
