/**
 * Answers every call, plays a file into it, and saves what the caller says.
 *
 *   npm i baileys @whiskeysockets/baileys-voip node-datachannel
 *   npx tsx answer-and-play.ts ./hello.mp3        # answer incoming calls
 *   npx tsx answer-and-play.ts ./hello.mp3 <jid>  # or call someone
 *
 * Needs FFmpeg on PATH for non-raw audio.
 */
import { createWriteStream } from 'node:fs'
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from 'baileys'
import {
	type Call,
	CallStatus,
	createAudioPlayer,
	createAudioResource,
	createCallManager,
	entersState
} from '@whiskeysockets/baileys-voip'

const [file = './hello.mp3', target] = process.argv.slice(2)
const { state, saveCreds } = await useMultiFileAuthState('auth_voip_example')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)

const calls = createCallManager(sock)
const player = createAudioPlayer()

async function talk(call: Call) {
	call.on('stateChange', (from, to) => console.log(`call ${call.id}: ${from.status} -> ${to.status}`))
	await entersState(call, CallStatus.Active, 30_000)

	call.subscribe(player)
	player.play(createAudioResource(file))

	call.receiver.subscribe(call.peer).pipe(createWriteStream(`${call.id}.s16le`))
	call.receiver.speaking.on('start', jid => console.log(`${jid} is speaking`))

	call.once(CallStatus.Ended, (_, { endReason }) => console.log('ended', endReason))
}

calls.on('incoming', async offer => {
	console.log(`call from ${offer.callerPn ?? offer.caller} (${offer.name ?? 'unknown'})`)
	await talk(await offer.accept())
})

sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
	if (qr) console.log('scan this QR with WhatsApp:', qr)
	if (connection === 'open' && target) await talk(await calls.place(target))
	if (connection === 'close') {
		const code = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode
		if (code !== DisconnectReason.loggedOut) console.log('connection closed, restart the example to reconnect')
	}
})
