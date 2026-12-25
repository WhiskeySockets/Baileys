import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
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
	close() {
		this.open = false
	}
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
const { decodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } =
	await import('../../WABinary')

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

const uploadedIds = (upload: BinaryNode) =>
	getBinaryNodeChildren(getBinaryNodeChild(upload, 'list'), 'key').map(key =>
		Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3)
	)

const idsFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i)

const undecryptable: BinaryNode = {
	tag: 'message',
	attrs: { from: '200000000000001@lid', id: 'RETRY1', type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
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
		get,
		account,
		defaultQueryTimeoutMs = 300,
		onActive
	}: {
		uploaded?: boolean
		keySaved?: boolean
		answers?: Partial<Record<Request, Answer>>
		get?: SignalKeyStore['get']
		/** What an earlier socket left behind */
		account?: { creds: AuthenticationCreds; saved: Map<string, KeyPair> }
		defaultQueryTimeoutMs?: number | null
		/** Runs when the socket sends `active`, which is when the server starts to deliver messages */
		onActive?: (sock: ReturnType<typeof makeWASocket>) => Promise<unknown>
	} = {}) => {
		const creds = account?.creds ?? initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const saved = account?.saved ?? new Map<string, KeyPair>()
		if (uploaded && !account) {
			creds.nextPreKeyId = creds.firstUnuploadedPreKeyId = 813
			if (keySaved) saved.set('812', Curve.generateKeyPair())
		}

		const keys = {
			get:
				get ??
				(async (type: string, ids: string[]) =>
					Object.fromEntries(ids.flatMap(id => (type === 'pre-key' && saved.has(id) ? [[id, saved.get(id)]] : [])))),
			set: async (data: SignalDataSet) => {
				for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
					if (key) saved.set(id, key)
					else saved.delete(id)
				}
			}
		} as unknown as SignalKeyStore
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			markOnlineOnConnect: false,
			defaultQueryTimeoutMs: defaultQueryTimeoutMs ?? undefined
		})
		teardown = () => sock.end(undefined)

		const log: string[] = []
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open') log.push('open')
		})
		const held: { request: Request; reply: () => void }[] = []
		const uploads: number[][] = []
		let holding: Request[] = []
		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			void (async () => {
				const node = await decodeSentFrame(data)
				const request = REQUESTS[getAllBinaryNodeChildren(node)[0]?.tag ?? '']
				if (node.tag !== 'iq' || !request) return
				log.push(request)
				if (request === 'upload') uploads.push(uploadedIds(node))
				if (request === 'active') await onActive?.(sock)
				const answer = answers[request] ?? ANSWERS[request]
				if (answer === 'none') return
				const reply = () => {
					log.push(`${request} answered`)
					const attrs = { id: node.attrs.id!, from: S_WHATSAPP_NET, type: answer === 'error' ? 'error' : 'result' }
					const content = answer === 'error' ? [{ tag: 'error', attrs: { code: '500', text: 'no' } }] : answer
					sock.ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs, content })
				}

				if (holding.includes(request)) held.push({ request, reply })
				else reply()
			})()
		}

		return {
			sock,
			log,
			/** The key IDs of every upload */
			uploads,
			account: { creds, saved },
			login: () => sock.ws.emit('CB:success', { tag: 'success', attrs: {} }),
			/** Keeps the answers back from now on. Returns a function that gives them. */
			hold: (...requests: Request[]) => {
				holding = requests.length ? requests : (Object.keys(ANSWERS) as Request[])
				return () => {
					holding = []
					for (const { reply } of held.splice(0)) reply()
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

	it('upload keys before the connection opens if the newest key is not saved', async () => {
		const { login, log, requests, opened } = setup({ keySaved: false })

		login()
		await opened()

		expect(requests()).toEqual(['count', 'active', 'media_conn', 'upload'])
		expect(log.indexOf('upload answered')).toBeLessThan(log.indexOf('open'))
	})

	it('go on for a new account if `active` fails', async () => {
		const { login, requests, opened } = setup({
			uploaded: false,
			answers: { count: countOf(0), active: 'error' }
		})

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

	it('let the connection open if the store cannot be read', async () => {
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

	it('let the connection open if the store hangs and the count gets no answer', async () => {
		const { login, requests, opened } = setup({
			get: (() => new Promise(() => {})) as never,
			answers: { count: 'none' }
		})

		login()
		await opened()

		expect(requests()).toEqual(['count', 'active', 'media_conn'])
	})

	it('are not followed by an upload if the connection ended while the store was read', async () => {
		let answerRead: (value: object) => void = () => {}

		const { sock, login, log } = setup({ get: (() => new Promise(resolve => (answerRead = resolve))) as never })
		login()
		await pause()

		await sock.end(undefined)
		answerRead({})
		await pause()

		expect(log).not.toContain('upload')
		expect(log).not.toContain('open')
	})

	it('do not touch the keys the server may still hand out while new ones are on their way', async () => {
		const { login, log, hold, uploads, account, opened } = setup({ answers: { count: countOf(2) } })
		const release = hold('upload')

		login()
		await waitFor(() => log.includes('upload') && log.includes('active answered'))
		await pause()

		// the server delivers messages from here on, and one of them may need the last key it had
		expect(account.saved.has('812')).toBe(true)
		expect(uploads).toEqual([idsFrom(813, 812)])
		expect(log).not.toContain('open')
		release()
		await opened()
		expect(account.creds.firstUnuploadedPreKeyId).toBe(1625)
	})

	it('open the connection once if a message uses the newest key before the count arrives', async () => {
		const { login, log, hold, uploads, account, opened } = setup()
		const release = hold('count')
		login()
		await waitFor(() => log.includes('active answered'))

		account.saved.delete('812')
		release()
		await opened()
		await pause()

		expect(uploads).toEqual([idsFrom(813, 812)])
		expect(log.filter(entry => entry === 'open')).toHaveLength(1)
	})

	it('repeat an upload that was cut off at the next login, before `active`', async () => {
		const first = setup({ answers: { count: countOf(2), upload: 'none' } })
		first.login()
		await waitFor(() => first.log.includes('upload'))
		await first.sock.end(undefined)
		await pause()
		expect(first.log).not.toContain('open')

		const second = setup({ account: first.account, answers: { count: countOf(2) } })
		second.login()
		await second.opened()

		expect(second.requests()).toEqual(['count', 'upload', 'active', 'media_conn'])
		expect(second.uploads).toEqual(first.uploads)
	})

	it.each(['active', 'media_conn'] as const)('send %s again at the next login if it failed', async request => {
		const first = setup({ answers: { [request]: 'error' } })
		first.login()
		await first.opened()
		await pause()
		expect(first.log.filter(entry => entry === 'open')).toHaveLength(1)
		await first.sock.end(undefined)

		const second = setup({ account: first.account })
		second.login()
		await second.opened()

		expect(second.requests()).toEqual(['count', 'active', 'media_conn'])
	})

	it('do not wait for the media servers after `active` failed', async () => {
		const { login, opened } = setup({
			answers: { active: 'error', media_conn: 'none' },
			// a caller can turn the time limit of requests off
			defaultQueryTimeoutMs: null
		})

		login()

		await opened()
	})

	it('replace a missing key before a retry receipt can hide that it is missing', async () => {
		const retried = jest.fn()
		const { login, log, hold, account, uploads, opened } = setup({
			keySaved: false,
			onActive: async sock => {
				await sock.sendRetryRequest(undecryptable, true)
				retried()
			}
		})
		account.creds.account = {
			details: Buffer.alloc(1),
			accountSignatureKey: Buffer.alloc(32, 1),
			accountSignature: Buffer.alloc(64, 2),
			deviceSignature: Buffer.alloc(64, 3)
		}
		const release = hold('count')

		login()
		await pause(100)
		release()
		await opened()

		expect(retried).toHaveBeenCalledTimes(1)
		expect(uploads.map(ids => ids.length)).toEqual([812])
		expect(log.indexOf('upload answered')).toBeLessThan(log.indexOf('active'))
	})
})
