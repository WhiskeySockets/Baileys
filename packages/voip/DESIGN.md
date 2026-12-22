# baileys-voip: design

Status: implemented for 1:1 and group calls, voice and video, and call links. Checked with unit tests and with the real WASM module against a fake host; not yet tested against a live WhatsApp relay.

## Goal

Calls for Baileys users: place a call, answer one, start or join a group call or a call link, send audio and video into it and read the other side's audio and video out of it. The API borrows the primitives of `@discordjs/voice` (a connection with a state machine, players, resources, a receiver, `entersState`) so people who have written a Discord voice bot can use it without learning a new model.

Baileys stays the owner of the WhatsApp socket and of Signal. This package is a plugin: it takes a Baileys socket and never opens its own WhatsApp connection.

## Backend

The protocol and media code is the public whatsapp-rust VoIP stack (oxidezap/whatsapp-rust, the same repository `baileys-core` is built from), compiled to WebAssembly as a separate module so `baileys-core` does not grow. The bridge crate is `packages/voip/rust`; it wraps the host-driven call API, `whatsapp_rust::voip::direct`.

| Part | Where | wasm32 |
| --- | --- | --- |
| Call stanza builders and parsers (offer, accept, preaccept, transport, relaylatency, terminate, reject, video, group, call links) | `wacore/src/stanza/call.rs`, `group_call.rs` | yes |
| Call phases (`Idle → Calling → Ringing → WaitingRoom → Connecting → Active → Ended`) | `wacore/src/voip_control/signaling.rs` | yes |
| Sans-IO media engine: STUN allocate and keepalive, WARP, end-to-end SRTP, RTP/RTCP, jitter buffer, group mixer, H.264 packetization, video FEC | `wacore/src/voip/engine.rs` and siblings | yes |
| MLow codec (16 kHz mono, 60 ms frames) | `wacore/src/voip/mlow` | yes |
| Media backend on a non-`Client` host (`MediaBackendHost`, `WacoreVoipMediaBackend::with_host`) | `src/voip_control/wacore_backend.rs` | yes |
| Call orchestration with a host seam (`DirectCallHost`, `GroupCallHost`) | `src/voip/direct.rs` and siblings | yes, with `--no-default-features --features voip-mlow,js` |
| Standard Opus | whatsapp-rust links libopus (C, `voip-libopus`), which does not build for wasm32 | replaced, see below |
| DTLS, SCTP and the WebRTC DataChannel to the relay | `src/voip/transport/native.rs` (`rtc-*` crates) | no: dialed from JS instead |

### Host seam

The WASM module turns a JS `VoipHost` object (`src/host.ts`), implemented on the Baileys socket in `src/baileys-host.ts`, into whatsapp-rust's `DirectCallHost` and `GroupCallHost`:

| Host callback | Baileys implementation |
| --- | --- |
| `prepareKeys(peer, callKeyPlaintext)` | usync devices of the peer, `assertSessions`, `signalRepository.encryptMessage` per device |
| `userDevices(users)` | `getUSyncDevices`, without hosted (Cloud API) devices |
| `groupParticipants(group)` | `groupMetadata(group).participants` |
| `encryptForDevices(devices, plaintext, policy)` | like `prepareKeys` for a given device set. `skipUnverifiablePrekeys` (offers) skips devices it cannot key; `requireAll` (a group call's key rotation) fails on any |
| `sendAck(stanza)` | `sendMessageAck` for a received call stanza the engine took the ack of |
| `decrypt(from, type, enc)` | `signalRepository.decryptMessage` |
| `sendNode(node)` | `sock.sendNode` |
| `watchAck(id)` | a listener on the socket's `TAG:<id>` event, registered before the send |
| `readToken(jid)` / `issueToken(jid)` | the tc-token store used by `relayMessage` |
| `resolvePeer(jid)`, `namespaceAlias(jid)`, `learnIdentity(lid, pn)` | the LID mapping store, `getUSyncDevices` and `migrateSession` |
| `dialRelay(endpoint, events)` | node-datachannel in Node, `RTCPeerConnection` in a browser |

Nodes cross the boundary as WhatsApp binary-encoded bytes, so no JSON node shape has to be kept in sync with wacore. Everything the engine reports back (parsed stanzas, rosters, waiting rooms, call links, events, video frames) is a plain JS object with jids as strings; the bridge never serializes a `Jid` through serde. The shapes are typed in `src/wire.ts`.

### Inbound stanzas and acks

Every `<call>` stanza goes to `direct::ingest_call`, one at a time and in order. It returns notices (missed, ended elsewhere), the stanza's own call event, group controls that arrived before their offer, and who owns the ack. The manager surfaces them in that order.

Some call stanzas need a typed ack (`type="video"` for in-call video state, the call-control acks of group updates) or an ack sent early, before a slow key fan-out. On those the engine owns the ack. Baileys 7.2 added `sock.setCallStanzaHandler`: the manager registers through it and answers `'handled'` when the engine owns the ack, `'baileys'` otherwise, and Baileys sends its generic ack only in the second case. On an older Baileys without the hook the package taps `CB:call`, Baileys always acks, and typed acks still go out from the engine.

Every response matched to an ack waiter passes through `direct::observe_response` before the waiter resolves, so a call-link join binds its call id before admission controls for it arrive.

### Relay transport

To WhatsApp Web the relay speaks DTLS, then SCTP, then one pre-negotiated DataChannel (id 0, unordered, no retransmits) over UDP, behind an ICE check whose ufrag is the relay's `auth_token`. To the mobile apps it speaks plain UDP: the client sends a STUN Allocate (0x0003) with the relay token in attribute 0x4000 and a MESSAGE-INTEGRITY keyed by the relay `<key>`, then SRTP. The engine already builds that Allocate and the SRTP, so a dialer only has to move its packets.

Relays sent to an Android login carry no `auth_token`. The data channel dialers then use the relay token as the ufrag; it is 193 bytes (260 characters in base64), above libjuice's 256-character limit, and the relay does not answer an ICE bind carrying it in any case. `createUdpDialer` covers those sessions over `node:dgram`.

1. Now: the whatsapp-rust `RelayTransportFactory` is implemented in JS on a WebRTC stack fed with a synthetic SDP built from the relay endpoint (address, ICE ufrag and password). That is what WhatsApp Web does with `RTCPeerConnection`. In Node the stack is `node-datachannel` (libdatachannel, prebuilt binaries) as an optional peer dependency; in a browser it is the native `RTCPeerConnection`.
2. Later: make the Rust `RelayStack` build for wasm32 (a wasm-capable crypto backend instead of `ring`, an injected clock instead of `Instant::now()`), then drive it over `node:dgram` and drop the native dependency.

### Audio

- The PCM format at the package boundary is signed 16-bit little-endian, mono, 16 kHz, 960 samples (60 ms) per frame, both ways.
- MLow runs in WASM. Group calls are mixed by the engine into the same single PCM stream.
- Standard Opus: some participants send it instead of MLow. whatsapp-rust's adapter is libopus, which needs a C toolchain the wasm32 target does not have, so the bridge installs its own codec factory built on `opus1`, a pure Rust port of libopus 1.6 (BSD-3-Clause), through `WacoreVoipMediaBackend::with_audio_codec_factory`. Each stream gets its own decoder with libopus packet-loss concealment; the call-wide codec also encodes, for a peer that selects Opus. Measured against native libopus, `opus1` decodes SILK and hybrid streams bit-exact and CELT within one LSB. Compiling libopus itself for wasm32 also works, but needs an LLVM clang with the WebAssembly target for every contributor and CI, and its fixed-point build differs from the float reference on CELT concealment.
- Other inputs (files, URLs, any sample rate) go through `createAudioResource`, which converts with FFmpeg like `@discordjs/voice` does.

### Video

- The engine takes and returns H.264 Constrained Baseline (`avc1.42E01F`) access units in Annex-B form, SPS and PPS on every IDR, on a 90 kHz clock.
- The bridge gives each call one input and one output channel for the life of the call, so video started, stopped and resumed reuses them. JS pushes each access unit with its timestamp (`VideoSource::timed_frames`); access units queued while video was off are dropped when it starts, so a resumed stream does not begin with frames that cannot be decoded.
- `createVideoResource` decodes any input with one FFmpeg process and encodes with a second (libx264, `-tune zerolatency`). A keyframe request restarts the encoder at the next frame, whose first picture is an IDR.
- `VideoPlayer` paces access units at the resource's frame rate on one 90 kHz clock. The call forwards the engine's `VideoKeyframeNeeded` to it.
- `VideoReceiver` splits received video per sender and device. 1:1 video carries no sender, so the call fills in the peer. A new subscriber waits for a keyframe and asks the sender for one.

### Timers

The engine is sans-IO and runs on a `wacore::runtime::Runtime` over the JS event loop (`spawn_local` and `setTimeout`). Players pace themselves with drift-corrected timers.

## API

| Discord voice | This package | Notes |
| --- | --- | --- |
| `joinVoiceChannel` | `calls.place(jid, options)`, `calls.placeGroupCall(targets \| groupJid, options)`, `calls.joinCallLink(link, options)`, `offer.accept(options)` | `{ video, fps }` everywhere |
| `VoiceConnection` | `Call` | `status`, `stateChange`, `destroy()` (hang up), `subscribe(audioPlayer \| videoPlayer)`, `receiver` |
| `VoiceConnectionStatus` | `CallStatus`: `Offering`, `Ringing`, `Waiting`, `Connecting`, `Active`, `Ended` | `Waiting` is a call link's waiting room; `Ended` carries a reason |
| `AudioPlayer`, `AudioPlayerStatus` | same names, plus `VideoPlayer` and `VideoPlayerStatus` | |
| `createAudioResource`, `StreamType` | same names, plus `createVideoResource` and `VideoStreamType` | `StreamType.Raw` means 16 kHz mono s16le here |
| `VoiceReceiver.subscribe(userId)` | `call.receiver.subscribe(jid, { end })`, `call.receiver.video(jid)` | PCM `Readable` and Annex-B `Readable`; `speaking` emits `start` / `end` |
| `entersState` | same | calls and both players |
| adapter creator | `createCallManager(sock)` | |

Call extras: video (`startVideo`, `acceptVideo`, `resumeVideo`, `stopVideo`, `setVideoOrientation`, `requestKeyframe`, `videoUpgradeRequest` and `peerVideo` events), groups (`participants`, `groupState`, `invite`, `ring`, `raiseHand`, `react`, `startScreenShare`, `stopScreenShare`, `rosterUpdate`, `participantJoin`, `participantLeave`, `handRaised`, `reaction`, `screenShare` events), waiting rooms (`setApprovalRequired`, `admit`, `deny`, `waitingRoom` event), `setMuted`, `stats()`.

Manager extras: `createCallLink(media)`, `previewCallLink(link)`, events `incoming`, `missed`, `endedElsewhere`, `groupCallNotice`, `error`.

## Packaging

- `packages/voip`, published as `baileys-voip`.
- Peer dependency on `baileys` (`^7.2.0`). Optional peer dependency `node-datachannel`; FFmpeg on the system for non-raw media.
- The WASM module is built from `packages/voip/rust` with `node scripts/build-wasm.mjs` and a `wasm-bindgen` CLI matching `Cargo.lock`. `rust/Cargo.toml` takes whatsapp-rust, wacore and wacore-binary from git at a pinned `rev`, so the build ignores local checkouts. To try local whatsapp-rust changes, point those dependencies at the checkout with a `path` (or a `[patch]` section) for the session.

### whatsapp-rust branches this needs

- `feat/voip-direct-parity` (oxidezap/whatsapp-rust#2223): group calls, video, call links and controls on the host path.
- `feat/voip-host-codec-factory`: `WacoreVoipMediaBackend::with_audio_codec_factory`, so a host can supply the Opus codec.

Until both are on `main`, the pinned `rev` has to be a commit with both, the second branch on top of the first.

## Tests

- Unit: the call state machine, players, receivers, Annex-B, the manager's ingest, ack and event handling, and every call control, with a fake engine.
- Smoke: the real WASM module against a fake host. It checks the stanzas for a 1:1 video offer, group offers and a call-link create and preview, and the ack decision of ingest.
- Rust: the Opus codec's round trip and concealment, natively.
- Not done: live calls. The sentinel-tests calling suites and a manual live script with two test accounts are the next step.

## Open questions

1. MLow is a clean-room implementation of WhatsApp's own codec, checked against vectors from WhatsApp Web. Shipping it in a public npm package is a licensing and provenance decision for the maintainers.
2. Whether a release ships with the `node-datachannel` dependency or waits for the wasm relay stack.
3. `opus1` is young (forked from `opus-rs` in late 2026). If it stalls, `opus-rs` has a similar API, and libopus compiled for wasm32 is the fallback.
