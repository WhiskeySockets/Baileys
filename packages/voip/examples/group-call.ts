/**
 * Group calls: rings a WhatsApp group (or a list of people), plays a file into the call, records
 * the mix of everyone, and logs who joins, leaves, raises a hand or reacts. Answers group calls
 * too. With a call link instead of a target it joins the link.
 *
 *   In this repo: pnpm --filter baileys-voip example:group ./hello.mp3 <target>
 *   npx tsx group-call.ts ./hello.mp3 120363000000000000@g.us      # ring every member
 *   npx tsx group-call.ts ./hello.mp3 111@lid,222@lid              # ring these people
 *   npx tsx group-call.ts ./hello.mp3 https://call.whatsapp.com/audio/...  # join a call link
 *   npx tsx group-call.ts ./hello.mp3 link                         # create a link and wait
 *   npx tsx group-call.ts ./hello.mp3                              # answer group calls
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
const player = createAudioPlayer()

async function join(call: Call) {
	call.on('stateChange', (from, to) => console.log(`call ${call.id}: ${from.status} -> ${to.status}`))
	call.on('participantJoin', participant => console.log(`+ ${participant.jid}`))
	call.on('participantLeave', participant => console.log(`- ${participant.jid}`))
	call.on('handRaised', (jid, raised) => console.log(`${jid} ${raised ? 'raised' : 'lowered'} a hand`))
	call.on('reaction', ({ participant, emoji, removed }) => !removed && console.log(`${participant}: ${emoji}`))
	call.on('waitingRoom', async room => {
		// As the link's admin, let everyone in.
		if (!room.isAdmin) return
		for (const user of room.users) await call.admit(user.jid).catch(console.error)
	})

	if (call.status === CallStatus.Waiting) console.log('in the waiting room until an admin admits us')
	try {
		await entersState(call, CallStatus.Active, 120_000)
	} catch (error) {
		await call.hangup()
		throw error
	}

	console.log('in the call with', call.participants.map(participant => participant.jid).join(', '))

	call.subscribe(player)
	player.play(createAudioResource(file))
	// The engine mixes everyone into one stream; `subscribe()` without a jid gives that mix.
	call.receiver.subscribe().pipe(createWriteStream(`${call.id}.s16le`))
	call.react('👋')

	call.once(CallStatus.Ended, (_, { endReason }) => console.log('ended', endReason))
}

// The manager does not await its listeners, so failures are caught here rather than left unhandled.
calls.on('incoming', offer => {
	console.log(`${offer.isGroup ? 'group' : '1:1'} call from ${offer.callerPn ?? offer.caller}`)
	offer
		.accept()
		.then(join)
		.catch((error: unknown) => console.error('call failed', error))
})
calls.on('groupCallNotice', notice => console.log(`a group call started in ${notice.from}`))
calls.on('missed', (callId, reason) => console.log(`missed ${callId} (${reason})`))

async function start(target: string): Promise<Call> {
	if (target === 'link') {
		const link = await calls.createCallLink('audio')
		console.log(`call link: ${link.url}`)
		return calls.joinCallLink(link.url)
	}

	if (target.startsWith('https://')) return calls.joinCallLink(target)
	return calls.placeGroupCall(target.endsWith('@g.us') ? target : target.split(','))
}

sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
	if (qr) qrcode.generate(qr, { small: true })
	if (connection === 'open' && target) {
		start(target)
			.then(join)
			.catch((error: unknown) => console.error('call failed', error))
	}

	if (connection === 'close') {
		const code = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode
		if (code !== DisconnectReason.loggedOut) console.log('connection closed, restart the example to reconnect')
	}
})
