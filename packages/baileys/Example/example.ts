/**
 * Small bot: one socket for its whole life (link, answer, reconnect, shut down).
 * Run `pnpm example` (QR), add `--use-pairing-code` (code), or `--do-reply` (answer others too).
 * Send "!help" from the linked phone in any chat to see the commands.
 */
import P from 'pino'
// @ts-expect-error no types
import qrcode from 'qrcode-terminal'
import { createInterface } from 'readline/promises'
import makeWASocket, {
	type AnyMessageContent,
	defaultReconnectPolicy,
	DisconnectReason,
	isJidBroadcast,
	isJidNewsletter,
	makeCacheableSignalKeyStore,
	normalizeMessageContent,
	useSqliteAuthState
} from '../src'

const AUTH_DB = './baileys_auth_info.db'
const logger = P({ level: process.env.LOG_LEVEL ?? 'warn', transport: { target: 'pino-pretty' } })
const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: AUTH_DB })
if (process.env.ADV_SECRET_KEY) state.creds.advSecretKey = process.env.ADV_SECRET_KEY // for mock-server tests

// Ask before connecting: WhatsApp doesn't wait for someone who is still typing.
let phoneNumber: string | undefined
if (process.argv.includes('--use-pairing-code') && !state.creds.account) {
	const rl = createInterface({ input: process.stdin, output: process.stdout })
	phoneNumber = (await rl.question('Phone number, with country code: ')).replace(/\D/g, '')
	rl.close()
}

const sock = makeWASocket({
	logger,
	auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
	...(process.env.SOCKET_URL && { waWebSocketUrl: process.env.SOCKET_URL }),
	autoConnect: false, // wait for connect(), then reconnect on the same socket
	reconnect: ctx => {
		const delay = defaultReconnectPolicy(ctx)
		const code = ctx.statusCode ?? 'no code'
		if (delay === false) {
			const hint = code === DisconnectReason.loggedOut ? ` Delete ${AUTH_DB} (and -wal/-shm) and link again.` : ''
			console.log(`Stopped (${code}).${hint}`)
			process.exitCode = 1
		} else console.log(`Disconnected (${code}). Attempt ${ctx.attempt} in ${delay} ms.`)
		return delay
	}
})

// Register every listener before connect(), so no event is missed.
sock.ev.on('creds.update', saveCreds)
let codeRequested = false
sock.ev.on('connection.update', async ({ connection, qr }) => {
	if (qr && !phoneNumber) qrcode.generate(qr, { small: true })
	else if (qr && phoneNumber && !codeRequested) {
		codeRequested = true // first QR means WhatsApp is ready for a pairing code too
		try {
			console.log('Pairing code:', await sock.requestPairingCode(phoneNumber))
		} catch (err) {
			codeRequested = false // try again on the next QR
			logger.error({ err }, 'pairing code request failed')
		}
	}
	if (connection === 'open') console.log('Connected as', sock.user?.id)
})

sock.ev.on('messages.upsert', async ({ messages, type }) => {
	if (type !== 'notify') return // skip history and messages this socket sent
	for (const msg of messages) {
		const jid = msg.key.remoteJid
		if (!jid || isJidBroadcast(jid) || isJidNewsletter(jid)) continue // skip Status and channels
		if (!msg.key.fromMe && !process.argv.includes('--do-reply')) continue
		const content = normalizeMessageContent(msg.message) // unwraps disappearing messages, etc.
		const text = (content?.conversation ?? content?.extendedTextMessage?.text)?.trim().toLowerCase()
		const reply = new Map<string, AnyMessageContent>([
			['!help', { text: 'Commands: !help, !ping, !react, !poll' }],
			['!ping', { text: 'pong' }],
			['!react', { react: { text: '👋', key: msg.key } }],
			['!poll', { poll: { name: 'Lunch?', values: ['Pizza', 'Sushi', 'Salad'], selectableCount: 1 } }]
		]).get(text ?? '')
		// Catch errors so one failed send doesn't become an unhandled rejection.
		if (reply) await sock.sendMessage(jid, reply, { quoted: msg }).catch(err => logger.error({ err }, 'send failed'))
	}
})

// Clean shutdown: disconnect, flush creds, then close the database last.
for (const signal of ['SIGINT', 'SIGTERM'] as const)
	process.once(signal, async () => {
		await sock.destroy()
		await saveCreds()
		close()
	})

await sock.connect().catch(err => {
	if (sock.status === 'destroyed') return
	logger.error({ err }, 'could not connect')
	process.exitCode = 1
})
