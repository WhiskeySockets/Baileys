//! WebAssembly bindings for whatsapp-rust's calling stack, driven by a Baileys socket.
//!
//! The TypeScript side passes a `VoipHost` object (packages/voip/src/host.ts). This crate turns it
//! into a whatsapp-rust `DirectCallHost` and `GroupCallHost`, a `MediaBackendHost` for the resident
//! media engine and a `RelayTransportProvider`, then exposes the host-driven call API
//! (`whatsapp_rust::voip::direct`: ingest, 1:1 and group calls, call links, every call control) to
//! JS. Signaling, call state, SRTP, RTP/RTCP, STUN, MLow and the group mixer all run in Rust.

mod call;
mod engine;
mod host;
mod js;
mod media;
mod relay;
mod runtime;
mod wire;

pub use call::VoipCall;
pub use engine::VoipEngine;
