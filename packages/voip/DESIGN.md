# @whiskeysockets/baileys-voip: design draft

Status: implemented for 1:1 voice calls (7.2.0). Not yet tested against a live WhatsApp relay.

## Goal

Voice calls for Baileys users: place a 1:1 call, answer one, send audio into it and read the other side's audio out of it. Group calls and video come later. The API borrows the primitives of `@discordjs/voice` (a connection with a state machine, an audio player, audio resources, a receiver, `entersState`) so people who have written a Discord voice bot can use it without learning a new model.

Baileys stays the owner of the WhatsApp socket and of Signal. This package is a plugin: it takes a Baileys socket and never opens its own WhatsApp connection.

## Backend

The protocol and media code is the public whatsapp-rust VoIP stack (oxidezap/whatsapp-rust, the same repository `@whiskeysockets/baileys-core` is built from), compiled to WebAssembly as a separate module so `baileys-core` does not grow.

What compiles to `wasm32-unknown-unknown` today (checked against `origin/main` fc6060a3, which contains the rev the core pins):

| Part | Where | wasm32 |
| --- | --- | --- |
| Call stanza builders and parsers (offer, accept, preaccept, transport, relaylatency, terminate, reject, video, group) | `wacore/src/stanza/call.rs`, `group_call.rs` | yes |
| Call phases (`Idle → Calling → Ringing → Connecting → Active → Ended`) | `wacore/src/voip_control/signaling.rs` | yes |
| Sans-IO media engine: STUN allocate and keepalive, WARP, end-to-end SRTP, RTP/RTCP, jitter buffer | `wacore/src/voip/engine.rs` and siblings | yes |
| MLow codec (16 kHz mono, 60 ms frames) | `wacore/src/voip/mlow` | yes |
| Media backend on a non-`Client` host (`MediaBackendHost`, `WacoreVoipMediaBackend::with_host`) | `src/voip_control/wacore_backend.rs`, patched in this work | yes |
| Call orchestration with a host seam (`DirectCallHost`: Signal encrypt/decrypt, send node, wait for ack, tc tokens) | `src/voip/direct.rs`, `facade.rs` | yes, with `--no-default-features --features voip-mlow,js` |
| DTLS, SCTP and the WebRTC DataChannel to the relay | `src/voip/transport/native.rs` (`rtc-*` crates) | no: `ring`, getrandom 0.2 and `Instant::now()` |
| Opus | `opus` crate (libopus, C) | no |

### Host seam

The wasm module exposes the whatsapp-rust `DirectCallHost` contract as JS callbacks, implemented on the Baileys socket:

| Host callback | Baileys implementation |
| --- | --- |
| `prepareKeys(devices, callKeyPlaintext)` | `sock.signalRepository.encryptMessage` per device, after `assertSessions` |
| `decrypt(from, enc)` | `sock.signalRepository.decryptMessage` |
| `sendNode(node)` | `sock.sendNode` |
| `watchAck(id)` | the socket's ack waiter for the stanza id |
| `readToken(jid)` / `issueToken(jid)` | the tc-token store used by `relayMessage` |
| `resolvePeer(jid)` | LID mapping store and `getUSyncDevices` |

Inbound call stanzas come from `sock.ws.on('CB:call')` and acks for offers from the ack handler. Baileys keeps emitting its existing `call` event, so apps that only use `rejectCall` see no change.

Required Baileys change (additive, in a 7.1.x or 7.2.0 release): a small `sock.voip` hook surface that exposes the ack waiter and tc-token read/issue, which today are internal. Everything else above is already public on the socket.

### Relay transport

The relay speaks DTLS, then SCTP, then one pre-negotiated DataChannel (id 0, unordered, no retransmits) over UDP. Plain `node:dgram` is not enough.

Plan:

1. 7.2.0: implement the whatsapp-rust `RelayTransportProvider` in JS on a WebRTC stack fed with a synthetic SDP built from `RelayEndpointParams` (address, ICE ufrag and password). That is what WhatsApp Web does with `RTCPeerConnection`. In Node the stack is `node-datachannel` (libdatachannel, prebuilt binaries) as an optional peer dependency; in a browser it is the native `RTCPeerConnection`.
2. Later: make the Rust `RelayStack` build for wasm32 (getrandom `js`, a wasm-capable crypto backend instead of `ring`, an injected clock instead of `Instant::now()`), then drive it over `node:dgram` and drop the native dependency.

### Audio

- MLow runs in wasm. The PCM format at the package boundary is signed 16-bit little-endian, mono, 16 kHz, 960 samples (60 ms) per frame.
- Opus is optional. If the app installs an Opus encoder (for example `@discordjs/opus` or `opusscript`), the package uses the encoded-audio path and negotiates Opus.
- Other inputs (files, URLs, any sample rate) go through `createAudioResource`, which converts to the PCM format with FFmpeg when FFmpeg is available, like `@discordjs/voice` does.

### Timers

The engine is sans-IO: the package feeds it a monotonic clock (`performance.now()`), a 20 ms playout tick, and the 1 s keepalive and 1.5 s RTCP timers. One `setInterval` per active call drives `pollOutput`.

## API

```ts
import makeWASocket from 'baileys'
import { createCallManager, createAudioPlayer, createAudioResource, entersState, CallStatus } from '@whiskeysockets/baileys-voip'

const sock = makeWASocket({ ... })
const calls = createCallManager(sock)

// outgoing
const call = calls.place('123456789@s.whatsapp.net')
await entersState(call, CallStatus.Active, 30_000)
const player = createAudioPlayer()
call.subscribe(player)
player.play(createAudioResource('./hello.ogg'))

// incoming
calls.on('incoming', async offer => {
	const call = await offer.accept()
	call.receiver.subscribe(offer.from).pipe(somePcmSink)
})
```

| Discord voice | This package | Notes |
| --- | --- | --- |
| `joinVoiceChannel` | `calls.place(jid, options)` and `offer.accept()` | Calls are placed or answered, not joined |
| `VoiceConnection` | `Call` | `status`, `stateChange` event, `destroy()` (hang up), `subscribe(player)`, `receiver` |
| `VoiceConnectionStatus` | `CallStatus`: `Offering`, `Ringing`, `Connecting`, `Active`, `Ended` | Mirrors whatsapp-rust `CallPhase`; `Ended` carries a reason |
| `AudioPlayer`, `AudioPlayerStatus` | same names | `Idle`, `Buffering`, `Playing`, `Paused`, `AutoPaused` |
| `createAudioResource`, `StreamType` | same names | `StreamType.Raw` means 16 kHz mono s16le here |
| `VoiceReceiver.subscribe(userId)` | `call.receiver.subscribe(jid, { end })` | Returns a PCM `Readable`; `speaking` emits `start` / `end` |
| `entersState` | same | |
| adapter creator | `createCallManager(sock)` | Requires a Baileys socket at a supported version |

Call-level extras: `call.mute(boolean)`, `call.stats()` (relay, codec, loss, jitter), `call.id`, `call.peer`, `call.endReason`, and `offer.reject(reason?)`.

## Packaging

- `packages/voip`, published as `@whiskeysockets/baileys-voip`, released with `voip-release.yml` on npm trusted publishing like the other packages.
- Peer dependency on `baileys` (`^7.2.0`). Optional peer dependencies: `node-datachannel`, an Opus encoder, `ffmpeg-static` or a system FFmpeg.
- The wasm module is built from a crate in `packages/voip/rust` that pins oxidezap/whatsapp-rust at the same kind of rev pin as `packages/core`.

## Tests

- Unit: stanza round trips against whatsapp-rust's KAT vectors, the state machine, player and receiver behaviour with a fake engine.
- The sentinel-tests calling suites (`wa.calling.state-v1`, `wa.calling.boundaries-v1`, `wa.calling.offer-v1`, `library.calling.signaling-v1`, `library.calling.control-v1`, `library.calling.accept-v1`) through the Baileys Sentinel adapter.
- A manual live test script with two test accounts. No live calls in CI.

## Open questions

1. MLow is a clean-room implementation of WhatsApp's own codec, checked against vectors from WhatsApp Web. Shipping it in a public npm package is a licensing and provenance decision for the maintainers.
2. Whether 7.2.0 ships with the `node-datachannel` dependency or waits for the wasm relay stack.
3. Unvalidated protocol choices upstream: the port 3480 preference, relay credential rotation (not passed to the transport yet), and the video offer shape. Audio-only 1:1 avoids the last one.
4. Group calls: upstream implements them (call links, waiting room, rekeying, mixer). They are out of scope for 7.2.0 and can follow in a 7.2.x release.
