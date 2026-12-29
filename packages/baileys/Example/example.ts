/**
 * A small bot that keeps one socket for its whole life: link, answer, reconnect, shut down.
 *
 *   pnpm example                       scan a QR code
 *   pnpm example --use-pairing-code    link with a code instead
 *   pnpm example --do-reply            answer other people too, not only the linked account
 *
 * Send "!help" from the linked phone, in any chat, to see the commands.
 */
import P from 'pino'
// @ts-expect-error no types
import qrcode from 'qrcode-terminal'
import { createInterface } from 'readline/promises'
import makeWASocket, {
	type AnyMessageContent,
	DEFAULT_CONNECTION_CONFIG,
	defaultReconnectPolicy,
	DisconnectReason,
	isJidGroup,
	isLidUser,
	isPnUser,
	makeCacheableSignalKeyStore,
	normalizeMessageContent,
	useMultiFileAuthState,
	type WAMessage
} from '../src'

const AUTH_FOLDER = 'baileys_auth_info'
const usePairingCode = process.argv.includes('--use-pairing-code')
const doReplies = process.argv.includes('--do-reply')

// Everything goes to wa-logs.txt. The terminal only gets what matters, so the QR code stays readable.
const logger = P({
	level: 'trace',
	transport: {
		targets: [
			{ target: 'pino-pretty', options: { colorize: true }, level: process.env.LOG_LEVEL ?? 'warn' },
			{ target: 'pino/file', options: { destination: './wa-logs.txt' }, level: 'trace' }
		]
	}
})

const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER)
// only for tests against a mock server
if (process.env.ADV_SECRET_KEY) state.creds.advSecretKey = process.env.ADV_SECRET_KEY

// Ask before connecting: WhatsApp doesn't wait for someone who is still typing.
const phoneNumber = usePairingCode && !state.creds.account ? await askPhoneNumber() : undefined

const sock = makeWASocket({
	logger,
	auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
	waWebSocketUrl: process.env.SOCKET_URL ?? DEFAULT_CONNECTION_CONFIG.waWebSocketUrl,

	// The socket waits for connect(), survives disconnects and reconnects by itself.
	autoConnect: false,

	// Runs after every disconnect we didn't ask for. `false` means that this one is final.
	reconnect: context => {
		const delay = defaultReconnectPolicy(context)
		if (delay === false) {
			console.log(whyItStopped(context.statusCode))
			process.exitCode = 1
		} else {
			console.log(`Disconnected (${context.statusCode ?? 'no code'}). Attempt ${context.attempt} in ${delay} ms.`)
		}

		return delay
	}
})

// Register every listener before connect(), so no event is missed.
sock.ev.on('creds.update', saveCreds)

let codeRequested = false
let qrShown = false
sock.ev.on('connection.update', async update => {
	const { connection, qr, isNewLogin, loginFailure, passkeyRequired, receivedPendingNotifications } = update

	if (qr && !phoneNumber) {
		qrShown = true
		qrcode.generate(qr, { small: true })
	} else if (qr && phoneNumber && !codeRequested) {
		// The first QR code says that WhatsApp is ready for a pairing code too.
		codeRequested = true
		try {
			console.log('Pairing code:', await sock.requestPairingCode(phoneNumber))
		} catch (err) {
			codeRequested = false // try again with the next one
			logger.error({ err }, 'WhatsApp refused the pairing code request')
		}
	}

	if (isNewLogin) console.log('Linked. WhatsApp now restarts the connection.')
	if (connection === 'open') console.log('Connected as', sock.user?.id)
	if (receivedPendingNotifications) console.log('Caught up with everything that happened while offline.')
	if (loginFailure) console.log(`WhatsApp refused the login: ${loginFailure.kind}`, loginFailure.expiresAt ?? '')
	if (passkeyRequired) console.log('This account needs a passkey to link, which Baileys does not support yet.')
})

type Command = { help: string; run: (msg: WAMessage) => Promise<unknown> }

const commands: Record<string, Command> = {
	'!help': {
		help: 'list the commands',
		run: msg => reply(msg, { text: Object.entries(commands).map(([name, { help }]) => `${name}: ${help}`).join('\n') })
	},
	'!ping': { help: 'answer with pong', run: msg => reply(msg, { text: 'pong' }) },
	'!react': { help: 'react to your message', run: msg => reply(msg, { react: { text: '👋', key: msg.key } }) },
	'!poll': {
		help: 'send a poll',
		run: msg => reply(msg, { poll: { name: 'Lunch?', values: ['Pizza', 'Sushi', 'Salad'], selectableCount: 1 } })
	},
	'!status': {
		help: 'show the state of the socket',
		run: msg => reply(msg, { text: `${sock.status}, up ${Math.round(process.uptime())} s` })
	},
	'!reconnect': {
		help: 'close the connection and open it again, on the same socket',
		run: async () => {
			await sock.disconnect()
			await sock.connect()
		}
	},
	'!history': {
		help: 'ask the phone for 50 older messages of this chat',
		run: msg => sock.fetchMessageHistory(50, msg.key, msg.messageTimestamp!)
	},
	'!resend': { help: 'ask the phone to send your message again', run: msg => sock.requestPlaceholderResend(msg.key) }
}

const reply = (msg: WAMessage, content: AnyMessageContent) => sock.sendMessage(msg.key.remoteJid!, content, { quoted: msg })

sock.ev.on('messages.upsert', async ({ messages, type }) => {
	if (type !== 'notify') return // older messages, and the ones this socket sent

	for (const msg of messages) {
		const jid = msg.key.remoteJid ?? undefined
		if (!isPnUser(jid) && !isLidUser(jid) && !isJidGroup(jid)) continue // Status and channels
		if (!msg.key.fromMe && !doReplies) continue

		// removes wrappers, such as the one in chats with disappearing messages
		const content = normalizeMessageContent(msg.message)
		const text = content?.conversation ?? content?.extendedTextMessage?.text
		const name = text?.trim().toLowerCase()
		if (name === '!reconnect' && !msg.key.fromMe) continue
		const command = name?.startsWith('!') ? commands[name] : undefined

		// a failed command must not become an unhandled rejection, which would end the process
		await command?.run(msg).catch(err => logger.error({ err, text }, 'command failed'))
	}
})

// process() gets all events of a batch at once. Here it writes them to wa-logs.txt, to see what WhatsApp sends.
sock.ev.process(events => {
	for (const [event, data] of Object.entries(events)) {
		const sensitive = event === 'creds.update' || event === 'connection.update'
		logger.debug(sensitive ? { event } : { event, data }, 'event')
	}
})

// Ctrl+C: close the connection, save the session, then exit.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.once(signal, async () => {
		console.log('Closing.')
		await sock.destroy()
		await saveCreds()
	})
}

try {
	await sock.connect() // resolves when logged in, also when you had to scan a code first
} catch (err) {
	if (sock.status !== 'destroyed') {
		logger.error({ err }, 'could not connect')
		process.exitCode = 1
	}
}

async function askPhoneNumber() {
	const terminal = createInterface({ input: process.stdin, output: process.stdout })
	const answer = await terminal.question('Phone number, with country code: ')
	terminal.close()
	return answer.replace(/\D/g, '')
}

function whyItStopped(statusCode: number | undefined) {
	switch (statusCode) {
		case DisconnectReason.loggedOut:
			return `Logged out. Delete ${AUTH_FOLDER} and link again.`
		case DisconnectReason.connectionReplaced:
			return 'Another process uses this session. Stop it first.'
		case DisconnectReason.forbidden:
		case DisconnectReason.multideviceMismatch:
			return 'WhatsApp refuses this session. Check the account on the phone.'
		default:
			return qrShown && !state.creds.me && statusCode === DisconnectReason.timedOut
				? 'Nobody linked the account in time. Start again for a new code.'
				: 'Closed for good.'
	}
}
