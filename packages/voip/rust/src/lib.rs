//! WebAssembly bindings for whatsapp-rust's 1:1 calling stack, driven by a Baileys socket.
//!
//! The TypeScript side passes a `VoipHost` object (packages/voip/src/host.ts). This crate turns it
//! into a whatsapp-rust `DirectCallHost`, a `MediaBackendHost` for the resident media engine and a
//! `RelayTransportProvider`, then exposes the direct-call API (`ingest`, `call_pcm`, `accept_pcm`,
//! `terminate`) to JS. Signaling, call state, SRTP, RTP/RTCP, STUN and MLow all run in Rust.

mod call;
mod host;
mod js;
mod relay;
mod runtime;

pub use call::{VoipCall, VoipEngine};
