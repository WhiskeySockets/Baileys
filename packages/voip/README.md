# @whiskeysockets/baileys-voip

Voice calls for [Baileys](https://github.com/WhiskeySockets/Baileys): place a call, answer one, play audio into it and read the other side's audio out of it.

The calling stack is [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust)'s, compiled to WebAssembly: call signaling, the call state machine, SRTP, RTP/RTCP, STUN and the MLow codec all run in Rust. Baileys keeps the WhatsApp connection and Signal; this package plugs into a socket you already have.

The API follows `@discordjs/voice`, so a call works like a voice connection and audio goes through players and resources.

## Install

```sh
npm i @whiskeysockets/baileys-voip node-datachannel
```

`node-datachannel` opens the link to WhatsApp's media relay (DTLS, SCTP and a WebRTC data channel). FFmpeg on `PATH` (or `FFMPEG_PATH`) is needed to play anything other than raw PCM.

## Answer calls

```ts
import makeWASocket from 'baileys'
import { createAudioPlayer, createAudioResource, createCallManager, entersState, CallStatus } from '@whiskeysockets/baileys-voip'

const sock = makeWASocket({ auth })
const calls = createCallManager(sock)
const player = createAudioPlayer()

calls.on('incoming', async offer => {
	const call = await offer.accept()
	await entersState(call, CallStatus.Active, 30_000)

	call.subscribe(player)
	player.play(createAudioResource('./welcome.mp3'))

	call.receiver.subscribe(call.peer).pipe(someWritable) // s16le, mono, 16 kHz
})
```

`offer.reject()` declines the call on every device.

## Place a call

```ts
const call = await calls.place('5511999999999@s.whatsapp.net')
call.on('stateChange', (from, to) => console.log(from.status, '->', to.status))
await entersState(call, CallStatus.Active, 45_000)
call.subscribe(player)
```

`call.hangup()` ends it. `call.state.endReason` says who ended it and why.

## Reference

| Discord voice | Here |
| --- | --- |
| `joinVoiceChannel` | `calls.place(jid)` and `offer.accept()` |
| `VoiceConnection` | `Call`: `status`, `stateChange`, `subscribe(player)`, `receiver`, `hangup()` (alias `destroy()`) |
| `VoiceConnectionStatus` | `CallStatus`: `Offering`, `Ringing`, `Connecting`, `Active`, `Ended` |
| `createAudioPlayer`, `AudioPlayerStatus` | same |
| `createAudioResource`, `StreamType` | same; `StreamType.Raw` is s16le, mono, 16 kHz |
| `VoiceReceiver` | `call.receiver.subscribe(jid, { end })` and `call.receiver.speaking` |
| `entersState` | same |

Also: `call.setMuted(boolean)`, `call.stats()`, `calls.on('missed', callId => ...)`, `calls.active`.

### Audio format

PCM at the package boundary is signed 16-bit little-endian, mono, 16 kHz, in 60 ms frames (960 samples). `SAMPLE_RATE`, `FRAME_SAMPLES` and `FRAME_MS` are exported.

### Browsers

Pass the browser dialer, which uses `RTCPeerConnection`:

```ts
createCallManager(sock, { dialRelay: createBrowserDatachannelDialer() })
```

## Limits

- 1:1 voice calls. Group calls and video are not supported yet; Baileys still emits them through its `call` event.
- Audio uses MLow, WhatsApp's own codec.

See [DESIGN.md](./DESIGN.md) for how the pieces fit.
