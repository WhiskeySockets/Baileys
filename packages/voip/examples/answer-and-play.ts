/**
 * Answers every call, plays a file into it, and saves what the caller says.
 *
 *   In this repo: pnpm --filter baileys-voip example ./hello.mp3 [jid]
 *   npx tsx answer-and-play.ts ./hello.mp3        # answer incoming calls
 *   npx tsx answer-and-play.ts ./hello.mp3 <jid>  # or call someone
 *
 * Needs FFmpeg on PATH for non-raw audio.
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
	entersState
} from '../src/index.js'

const [file = './hello.mp3', target] = process.argv.slice(2)
const { state, saveCreds } = await useMultiFileAuthState(process.env.AUTH_DIR ?? 'examples/.auth')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)

const calls = createCallManager(sock)

async function talk(call: Call) {
	// One player per call, so a second caller does not restart the first one's file.
	const player = createAudioPlayer()
	call.on('stateChange', (from, to) => console.log(`call ${call.id}: ${from.status} -> ${to.status}`))
	call.once(CallStatus.Ended, (_, { endReason }) => {
		player.stop()
		console.log('ended', endReason)
	})
	try {
		await entersState(call, CallStatus.Active, 30_000)
	} catch (error) {
		await call.hangup()
		throw error
	}

	call.subscribe(player)
	player.play(createAudioResource(file))

	call.receiver.subscribe(call.peer).pipe(createWriteStream(`${call.id}.s16le`))
	call.receiver.speaking.on('start', jid => console.log(`${jid} is speaking`))
}

// The manager does not await its listeners, so failures are caught here rather than left unhandled.
calls.on('incoming', offer => {
	console.log(`call from ${offer.callerPn ?? offer.caller} (${offer.name ?? 'unknown'})`)
	offer
		.accept()
		.then(talk)
		.catch((error: unknown) => console.error('call failed', error))
})

sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
	if (qr) qrcode.generate(qr, { small: true })
	if (connection === 'open' && target) {
		calls
			.place(target)
			.then(talk)
			.catch((error: unknown) => console.error('call failed', error))
	}

	if (connection === 'close') {
		const code = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode
		if (code !== DisconnectReason.loggedOut) console.log('connection closed, restart the example to reconnect')
	}
})
