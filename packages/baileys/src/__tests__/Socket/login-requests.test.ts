import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, passes on every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: (data: Uint8Array) => void = () => {}
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { Curve, initAuthCreds } = await import('../../Utils')
const { decodeBinaryNode, getAllBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

type Request = 'count' | 'upload' | 'active' | 'media_conn'
type Answer = BinaryNode[] | 'error' | 'none'

const REQUESTS: { [tag: string]: Request } = {
	count: 'count',
	registration: 'upload',
	active: 'active',
	media_conn: 'media_conn'
}

const countOf = (value: number): BinaryNode[] => [{ tag: 'count', attrs: { value: String(value) } }]

const ANSWERS: Record<Request, Answer> = {
	count: countOf(800),
	upload: [],
	active: [],
	media_conn: [{ tag: 'media_conn', attrs: { auth: 'a', ttl: '3600' } }]
}

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

const pause = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (condition: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !condition(); await pause(5)) {
		if (Date.now() > deadline) throw new Error('waited too long')
	}
}

describe('the requests after a login', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
	})

	const setup = ({
		uploaded = true,
		keySaved = true,
		answers = {},
		get
	}: {
		uploaded?: boolean
		keySaved?: boolean
		answers?: Partial<Record<Request, Answer>>
		get?: SignalKeyStore['get']
	} = {}) => {
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const saved = new Map<string, KeyPair>()
		if (uploaded) {
			creds.nextPreKeyId = creds.firstUnuploadedPreKeyId = 813
			if (keySaved) saved.set('812', Curve.generateKeyPair())
		}

		const keys = {
			get:
				get ??
				(async (type: string, ids: string[]) =>
					Object.fromEntries(ids.flatMap(id => (type === 'pre-key' && saved.has(id) ? [[id, saved.get(id)]] : [])))),
			set: async (data: SignalDataSet) => {
				for (const [id, key] of Object.entries(data['pre-key'] ?? {})) saved.set(id, key!)
			}
		} as unknown as SignalKeyStore
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			markOnlineOnConnect: false,
			defaultQueryTimeoutMs: 300
		})
		teardown = () => sock.end(undefined)

		const log: string[] = []
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open') log.push('open')
		})
		const held: (() => void)[] = []
		let holding = false
		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			void (async () => {
				const node = await decodeSentFrame(data)
				const request = REQUESTS[getAllBinaryNodeChildren(node)[0]?.tag ?? '']
				if (node.tag !== 'iq' || !request) return
				log.push(request)
				const answer = answers[request] ?? ANSWERS[request]
				if (answer === 'none') return
				const reply = () => {
					log.push(`${request} answered`)
					const attrs = { id: node.attrs.id!, from: S_WHATSAPP_NET, type: answer === 'error' ? 'error' : 'result' }
					const content = answer === 'error' ? [{ tag: 'error', attrs: { code: '500', text: 'no' } }] : answer
					sock.ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs, content })
				}

				if (holding) held.push(reply)
				else reply()
			})()
		}

		return {
			sock,
			log,
			login: () => sock.ws.emit('CB:success', { tag: 'success', attrs: {} }),
			/** Keeps the answers back from now on. Returns a function that gives them. */
			hold: () => {
				holding = true
				return () => {
					holding = false
					for (const reply of held.splice(0)) reply()
				}
			},
			opened: () => waitFor(() => log.includes('open')),
			requests: () => log.filter(entry => entry in ANSWERS)
		}
	}

	it('go out together for an account that has uploaded keys before', async () => {
		const { login, hold, log, opened } = setup()
		const release = hold()

		login()
		await waitFor(() => log.length === 3)
		await pause()

		expect(log).toEqual(['count', 'active', 'media_conn'])
		release()
		await opened()
		expect(log.at(-1)).toBe('open')
	})

	it('wait for the upload if the account never uploaded keys', async () => {
		const { login, log, opened } = setup({ uploaded: false, answers: { count: countOf(0) } })

		login()
		await opened()

		expect(log).toEqual([
			...['count', 'upload', 'active', 'media_conn'].flatMap(request => [request, `${request} answered`]),
			'open'
		])
	})

	it('wait for the upload if the newest key is not saved', async () => {
		const { login, requests, opened } = setup({ keySaved: false })

		login()
		await opened()

		expect(requests()).toEqual(['count', 'upload', 'active', 'media_conn'])
	})

	it('upload keys before the connection opens if the server runs low', async () => {
		const { login, log, requests, opened } = setup({ answers: { count: countOf(2) } })

		login()
		await opened()

		expect(requests()).toEqual(['count', 'active', 'media_conn', 'upload'])
		expect(log.indexOf('upload answered')).toBeLessThan(log.indexOf('open'))
	})

	it('still wait for the upload if `active` fails', async () => {
		const { login, log, opened } = setup({ answers: { count: countOf(2), active: 'error' } })

		login()
		await opened()

		expect(log.indexOf('upload answered')).toBeGreaterThan(-1)
		expect(log.indexOf('upload answered')).toBeLessThan(log.indexOf('open'))
	})

	it.each(
		(['count', 'active', 'media_conn'] as const).flatMap(request => [
			[request, 'error'] as const,
			[request, 'none'] as const
		])
	)('let the connection open if %s gets the answer: %s', async (request, answer) => {
		const { login, requests, opened } = setup({ answers: { [request]: answer } })

		login()
		await opened()

		expect(requests()).toEqual(['count', 'active', 'media_conn'])
	})

	it('go out one by one if the store cannot be read', async () => {
		const { login, requests, opened } = setup({
			get: async () => {
				throw new Error('disk error')
			}
		})

		login()
		await opened()

		expect(requests()).toEqual(['count', 'active', 'media_conn'])
	})

	it('do not open a connection that ended before the answers', async () => {
		const { sock, login, hold, log } = setup({ answers: { count: countOf(2) } })
		const release = hold()
		login()
		await waitFor(() => log.length === 3)

		await sock.end(undefined)
		release()
		await pause()

		expect(log).not.toContain('open')
		expect(log).not.toContain('upload')
	})

	it('are not sent if the connection ended while the store was read', async () => {
		let answerRead: (value: object) => void = () => {}

		const { sock, login, log } = setup({ get: (() => new Promise(resolve => (answerRead = resolve))) as never })
		login()
		await pause()

		await sock.end(undefined)
		answerRead({ 812: Curve.generateKeyPair() })
		await pause()

		expect(log).toEqual([])
	})
})
