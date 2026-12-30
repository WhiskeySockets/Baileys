/**
 * Video calls, file in and file out: plays a video file (picture and sound) into the call and
 * records what the other side sends to `<call-id>.mp4` and `<call-id>.s16le`.
 *
 *   In this repo: pnpm --filter baileys-voip example:video ./clip.mp4 [jid]
 *   npx tsx video-call.ts ./clip.mp4        # answer incoming calls, with video
 *   npx tsx video-call.ts ./clip.mp4 <jid>  # or place a video call
 *
 * Needs FFmpeg with libx264 on PATH (or FFMPEG_PATH).
 */
import { createWriteStream } from 'node:fs'
// @ts-expect-error no types
import qrcode from 'qrcode-terminal'
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from 'baileys'
import {
	type Call,
	CallStatus,
	createAudioPlayer,
	createAudioResource,
	createCallManager,
	createVideoFileWriter,
	createVideoPlayer,
	createVideoResource,
	entersState
} from '../src/index.js'

const [file, target] = process.argv.slice(2)
if (!file) {
	console.error('usage: video-call.ts <video file> [jid]')
	process.exit(1)
}

const { state, saveCreds } = await useMultiFileAuthState(process.env.AUTH_DIR ?? 'examples/.auth')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)

const calls = createCallManager(sock)

async function talk(call: Call) {
	// Outgoing: the file's sound and picture. The video player re-encodes to what WhatsApp expects
	// (H.264 Constrained Baseline) and makes a keyframe whenever the call asks for one.
	const audio = createAudioPlayer()
	const video = createVideoPlayer()
	call.on('stateChange', (from, to) => console.log(`call ${call.id}: ${from.status} -> ${to.status}`))
	call.on('peerVideo', (videoState, jid) => console.log(`${jid} video: ${videoState}`))
	// An audio call the other side turns into a video call.
	call.on('videoUpgradeRequest', () => void call.acceptVideo().catch(console.error))
	call.once(CallStatus.Ended, () => {
		audio.stop()
		video.stop()
	})
	try {
		await entersState(call, CallStatus.Active, 45_000)
	} catch (error) {
		await call.hangup()
		throw error
	}

	call.subscribe(audio)
	call.subscribe(video)
	audio.play(createAudioResource(file!))
	video.play(createVideoResource(file!, { width: 640, height: 360, fps: 15 }))
	if (!call.videoEnabled) await call.startVideo({ fps: 15 })

	// Incoming: the other side's picture and sound.
	const recording = createVideoFileWriter(`${call.id}.mp4`, { fps: 15 })
	call.receiver.video().pipe(recording)
	call.receiver.subscribe().pipe(createWriteStream(`${call.id}.s16le`))

	call.once(CallStatus.Ended, (_, { endReason }) => {
		console.log('ended', endReason)
		recording.finished.then(
			() => console.log(`saved ${call.id}.mp4 and ${call.id}.s16le (s16le, mono, 16 kHz)`),
			error => console.error(`could not save ${call.id}.mp4`, error)
		)
	})
}

// The manager does not await its listeners, so failures are caught here rather than left unhandled.
calls.on('incoming', offer => {
	// Group video arrives per participant; this example records a single peer.
	if (offer.isGroup) {
		console.log(`declining group call ${offer.id}; see group-call.ts`)
		offer.reject().catch(console.error)
		return
	}

	console.log(`${offer.isVideo ? 'video' : 'voice'} call from ${offer.callerPn ?? offer.caller}`)
	offer
		.accept({ video: offer.isVideo })
		.then(talk)
		.catch((error: unknown) => console.error('call failed', error))
})

sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
	if (qr) qrcode.generate(qr, { small: true })
	if (connection === 'open' && target) {
		calls
			.place(target, { video: true, fps: 15 })
			.then(talk)
			.catch((error: unknown) => console.error('call failed', error))
	}

	if (connection === 'close') {
		const code = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode
		if (code !== DisconnectReason.loggedOut) console.log('connection closed, restart the example to reconnect')
	}
})
