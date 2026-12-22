# baileys-voip

Voice and video calls for [Baileys](https://github.com/WhiskeySockets/Baileys): place a call, answer one, start or join a group call or a call link, play audio and video into it and read the other side's audio and video out of it.

The calling stack is [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust)'s, compiled to WebAssembly: call signaling, the call state machine, group rosters and key rotation, SRTP, RTP/RTCP, STUN, the MLow and Opus codecs, the group mixer and H.264 packetization all run in Rust. Baileys keeps the WhatsApp connection and Signal; this package plugs into a socket you already have.

The API follows `@discordjs/voice`, so a call works like a voice connection and media goes through players and resources.

## Install

```sh
npm i baileys-voip node-datachannel
```

`node-datachannel` opens the link to WhatsApp's media relay (DTLS, SCTP and a WebRTC data channel). FFmpeg on `PATH` (or `FFMPEG_PATH`) is needed to play anything other than raw PCM, and FFmpeg with libx264 for video.

## Answer calls

```ts
import makeWASocket from 'baileys'
import { createAudioPlayer, createAudioResource, createCallManager, entersState, CallStatus } from 'baileys-voip'

const sock = makeWASocket({ auth })
const calls = createCallManager(sock)
const player = createAudioPlayer()

calls.on('incoming', async offer => {
	// The manager does not await this listener, so catch here: an unhandled rejection can end the process.
	let call
	try {
		call = await offer.accept()
		await entersState(call, CallStatus.Active, 30_000)
	} catch (error) {
		await call?.hangup()
		return console.error('call setup failed', error)
	}

	call.subscribe(player)
	player.play(createAudioResource('./welcome.mp3'))

	call.receiver.subscribe(call.peer).pipe(someWritable) // s16le, mono, 16 kHz
})
```

`offer.reject()` declines the call on every device. `offer.isVideo` and `offer.isGroup` say what is ringing; a group invitation also carries `offer.groupJid` and the roster so far in `offer.participants`.

## Place a call

```ts
const call = await calls.place('5511999999999@s.whatsapp.net')
call.on('stateChange', (from, to) => console.log(from.status, '->', to.status))
await entersState(call, CallStatus.Active, 45_000)
call.subscribe(player)
```

`call.hangup()` ends it. `call.state.endReason` says who ended it and why.

## Video

Video is H.264 Constrained Baseline (`avc1.42E01F`) in Annex-B form, the way WhatsApp sends it. A `VideoPlayer` plays a `VideoResource` into the call, and `call.receiver.video(jid)` gives the other side's video as an Annex-B byte stream.

```ts
import { createVideoFileWriter, createVideoPlayer, createVideoResource } from 'baileys-voip'

const call = await calls.place(jid, { video: true })
await entersState(call, CallStatus.Active, 45_000)

const video = createVideoPlayer()
call.subscribe(video)
video.play(createVideoResource('./clip.mp4', { width: 640, height: 360, fps: 15 }))

const recording = createVideoFileWriter(`${call.id}.mp4`)
call.receiver.video().pipe(recording)
```

- `createVideoResource` re-encodes any input FFmpeg can read with libx264. `VideoStreamType.Raw` takes yuv420p frames and `VideoStreamType.H264` passes a Baseline stream through untouched.
- `offer.accept({ video: true })` answers a video call with video. A voice call can be upgraded: `call.startVideo()` asks the peer, and when the peer asks, `call` emits `videoUpgradeRequest` and `call.acceptVideo()` answers it.
- `call.stopVideo()` stops sending; the peer's video keeps arriving. `call.resumeVideo()` turns it back on.
- When the engine needs a keyframe (a new receiver, packet loss), the subscribed `VideoPlayer` makes one. `call.requestKeyframe()` asks the other side for one, and `receiver.video()` does it for you when a stream starts.
- `call.setVideoOrientation(quarterTurns)` reports the camera's rotation; received frames carry the sender's in `call.videoReceiver`'s `frame` event.
- `peerVideo(state, jid)` reports the other side's video state.

## Group calls

```ts
// Ring every member of a WhatsApp group
const call = await calls.placeGroupCall('120363000000000000@g.us')
// or a list of people, optionally bound to a group
const adhoc = await calls.placeGroupCall(['111@lid', '222@lid'], { video: true })

call.on('participantJoin', participant => console.log('+', participant.jid))
call.on('participantLeave', participant => console.log('-', participant.jid))
await entersState(call, CallStatus.Active, 60_000)

call.subscribe(player)
call.receiver.subscribe().pipe(mixWritable) // everyone, mixed into one 16 kHz stream
call.receiver.video('111@lid').pipe(someH264Writable)
```

- `call.participants` is the connected roster, `call.groupState` the whole state (roster, waiting room, raised hands, screen shares), and `rosterUpdate` fires for every new roster.
- `call.invite(jid)` adds someone (a 1:1 call becomes a group call), `call.ring(jid)` rings a member who is not connected.
- `call.raiseHand()` and `call.raiseHand(false)`, `call.react('👍')`, `call.startScreenShare()` and `call.stopScreenShare()`. The matching events are `handRaised(jid, raised)`, `reaction({ participant, emoji, removed })` and `screenShare(jid, state)`.
- `call.kind` is `direct` or `group`.
- `calls.on('groupCallNotice', notice => ...)` reports a group call that started in one of your groups without ringing you.

## Voice chats

A voice chat is the lightweight group call of a WhatsApp group: members see a banner and join it, nobody is rung.

```ts
// Start one. Offer it to a member other than yourself.
const chat = await calls.startVoiceChat(groupJid, [memberJid], { timeoutMs: 60_000 })

// Join one that is open. Someone in the chat has to ring this device first.
const joined = await calls.acceptVoiceChatRing(groupJid, { timeoutMs: 120_000, signal })

joined.subscribe(player)
await calls.leaveVoiceChat(groupJid) // or chat.hangup()
```

- `startVoiceChat` resolves right after the offer is sent. With `timeoutMs` or `signal` it waits until someone joins (`CallStatus.Active`) and otherwise hangs up and rejects, so a chat nobody joins does not stay open.
- `acceptVoiceChatRing` resolves once someone rings this device from inside the chat (or already did) and the ring is accepted. `timeoutMs` defaults to 60 seconds; `signal` stops the wait.
- `calls.on('voiceChat', chat => ...)` reports a voice chat that opened in one of your groups. It cannot be joined from that announcement alone: the ring that follows arrives as `incoming` with `incoming.isVoiceChat` set. Use `acceptVoiceChatRing` rather than also calling `accept()` from an `incoming` listener.
- `calls.getVoiceChat(groupJid)` is the chat this device is in, and `calls.leaveVoiceChat(groupJid)` leaves it (`false` when there is none).
- WhatsApp refuses to start a voice chat in a large group with error 412. Joining one works at any size.

## Call links

```ts
const link = await calls.createCallLink('video') // { token, media, url }
const preview = await calls.previewCallLink(link.url) // creator, waiting room, admin
const call = await calls.joinCallLink(link.url, { video: true })
```

When the link has a waiting room, the call sits in `CallStatus.Waiting` until an admin admits it. As an admin, `call.on('waitingRoom', room => ...)` lists who waits, `call.admit(jid)` and `call.deny(jid)` decide, and `call.setApprovalRequired(boolean)` turns the waiting room on or off.

## Missed calls

`calls.on('missed', (callId, reason, { from, timestamp }) => ...)` fires when a call stopped ringing before you answered (`remote`) or was offered while this device was offline (`offline`). `calls.on('endedElsewhere', (callId, outcome) => ...)` fires when another of your devices answered (`accepted`) or declined (`rejected`) it.

## Reference

| Discord voice | Here |
| --- | --- |
| `joinVoiceChannel` | `calls.place(jid)`, `calls.placeGroupCall(...)`, `calls.joinCallLink(link)` and `offer.accept()` |
| `VoiceConnection` | `Call`: `status`, `stateChange`, `subscribe(player)`, `receiver`, `hangup()` (alias `destroy()`) |
| `VoiceConnectionStatus` | `CallStatus`: `Offering`, `Ringing`, `Waiting`, `Connecting`, `Active`, `Ended` |
| `createAudioPlayer`, `AudioPlayerStatus` | same, plus `createVideoPlayer` and `VideoPlayerStatus` |
| `createAudioResource`, `StreamType` | same, plus `createVideoResource` and `VideoStreamType`; `StreamType.Raw` is s16le, mono, 16 kHz |
| `VoiceReceiver` | `call.receiver.subscribe(jid, { end })`, `call.receiver.video(jid)` and `call.receiver.speaking` |
| `entersState` | same, for calls and both players |

Also: `call.setMuted(boolean)`, `call.stats()`, `calls.active`, `calls.ringing`, `calls.getVoiceChat(groupJid)`.

### Audio format

PCM at the package boundary is signed 16-bit little-endian, mono, 16 kHz, in 60 ms frames (960 samples). `SAMPLE_RATE`, `FRAME_SAMPLES` and `FRAME_MS` are exported. In a group call the engine mixes every participant into that one stream.

### Codecs

Calls use MLow, WhatsApp's own codec. Some clients send standard Opus instead, mostly in group calls; this package decodes and encodes it in WebAssembly with [opus1](https://github.com/RealEffect/opus1), a pure Rust port of libopus. `call.stats().foreignFramesDecoded` counts the Opus frames it decoded.

### Android logins

A session that logs in with an Android identity gets relays without an `auth_token`, and the data channel dialers cannot reach them. Pass the UDP dialer, which talks to the relay the way the official mobile apps do and needs no `node-datachannel`:

```ts
createCallManager(sock, { dialRelay: createUdpDialer() })
```

### Browsers

Pass the browser dialer, which uses `RTCPeerConnection`:

```ts
createCallManager(sock, { dialRelay: createBrowserDatachannelDialer() })
```

## Examples

In this repository, with `pnpm --filter baileys-voip`:

- `example ./hello.mp3 [jid]` answers (or places) a voice call, plays a file and records the caller.
- `example:video ./clip.mp4 [jid]` does the same with video, recording to `<call-id>.mp4`.
- `example:group ./hello.mp3 <group jid | jid,jid | call link | link>` starts or joins a group call and logs the roster.

## Call tester

`npx -p baileys-voip -p node-datachannel baileys-voip-tester` starts a local page (http://127.0.0.1:7480) for testing calls against real phones, with call controls and a per-device checklist. See [src/tester/README.md](./src/tester/README.md).

## Limits

- This package is new. Calls were tested against WhatsApp on iPhone, Mac, Android and Web, but expect rough edges and [report what you find](https://github.com/WhiskeySockets/Baileys/issues).
- Video is H.264 only; WhatsApp's AV1 is not supported.
- Screen sharing marks your video as a screen share; it does not capture the screen.

See [DESIGN.md](./DESIGN.md) for how the pieces fit.
