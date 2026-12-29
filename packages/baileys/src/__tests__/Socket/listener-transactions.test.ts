import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationState, SignalDataSet } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client that answers every query and hands over the messages that are sent */
class FakeSocketClient extends AbstractSocketClient {
	onNode: ((node: BinaryNode) => void) | undefined
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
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
		// 3 bytes of length come first, after the header of the first frame
		const frame = Buffer.from(data as Uint8Array)
		void decodeBinaryNode(frame.subarray(frame.subarray(0, 2).toString() === 'WA' ? 7 : 3)).then(node => {
			this.onNode?.(node)
			const { id } = node.attrs
			if (node.tag !== 'iq') return
			const isDigest = !!getBinaryNodeChild(node, 'digest')
			this.emit(
				`TAG:${id}`,
				isDigest
					? { tag: 'iq', attrs: { id, type: 'error' }, content: [{ tag: 'error', attrs: { code: '404' } }] }
					: { tag: 'iq', attrs: { id, type: 'result' } }
			)
		})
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
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { useMultiFileAuthState } = await import('../../Utils/use-multi-file-auth-state')
const { useSqliteAuthState } = await import('../../Utils/use-sqlite-auth-state')
const { decodeBinaryNode, getBinaryNodeChild, jidDecode } = await import('../../WABinary')
const { proto } = await import('protococktail')

const ME_LID = '123456789012345:4@lid'
const PEER = '222222222222222@lid'
const logger = P({ level: 'silent' })
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

type Store = { state: AuthenticationState; saveCreds: () => Promise<void> | void; close?: () => Promise<void> | void }

const stores: Record<string, (dir: string) => Promise<Store>> = {
	folder: dir => useMultiFileAuthState(dir),
	SQLite: dir => useSqliteAuthState({ dbPath: join(dir, 'auth.db') }),
	custom: async () => {
		const rows = new Map<string, unknown>()
		return {
			saveCreds: () => {},
			state: {
				creds: initAuthCreds(),
				keys: {
					get: async (type, ids) => {
						await pause(1)
						return Object.fromEntries(ids.map(id => [id, rows.get(`${type}/${id}`)])) as never
					},
					set: async (data: SignalDataSet) => {
						await pause(1)
						for (const [type, entries] of Object.entries(data)) {
							for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
						}
					}
				}
			}
		}
	}
}

/** The other side of the chat. It fails on a message whose key was used before. */
const makePeer = () => {
	const creds = initAuthCreds()
	const preKey = Curve.generateKeyPair()
	const rows: Record<string, Record<string, unknown>> = { 'pre-key': { 1: preKey } }
	const keys = addTransactionCapability(
		{
			get: async (type, ids) => Object.fromEntries(ids.map(id => [id, rows[type]?.[id]])) as never,
			set: async data => {
				for (const [type, entries] of Object.entries(data)) Object.assign((rows[type] ??= {}), entries)
			}
		},
		logger,
		{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
	)
	const repository = makeLibSignalRepository({ creds, keys }, logger)
	return {
		bundle: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		},
		read: async (enc: BinaryNode) => {
			const plaintext = await repository.decryptMessage({
				jid: ME_LID,
				type: enc.attrs.type as 'pkmsg' | 'msg',
				ciphertext: enc.content as Uint8Array
			})
			return proto.Message.decode(unpadRandomMax16(plaintext)).extendedTextMessage?.text
		}
	}
}

/** the messages that are sent, encrypted */
const encryptedParts = (node: BinaryNode): BinaryNode[] =>
	node.tag === 'enc' ? [node] : Array.isArray(node.content) ? node.content.flatMap(encryptedParts) : []

/** A bot that has a session with `PEER`. */
const setup = async (makeStore: (dir: string) => Promise<Store>) => {
	const dir = await mkdtemp(join(tmpdir(), 'baileys-listener-'))
	const store = await makeStore(dir)
	const { creds } = store.state
	creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: ME_LID, name: 'Me' }
	const warnings: string[] = []
	const log = logger.child({})
	log.child = () => log as never
	log.warn = ((_: unknown, text: string) => void warnings.push(text)) as never
	const own = jidDecode(ME_LID)!.user
	const devices = (account: string) => {
		const { user, server } = jidDecode(account)!
		return [{ user, server, device: user === own ? 4 : 0 }]
	}

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: log,
		auth: store.state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		retryRequestDelayMs: 0,
		userDevicesCache: {
			get: devices,
			mget: (accounts: string[]) => Object.fromEntries(accounts.map(account => [account, devices(account)])),
			set: () => {},
			del: () => {},
			flushAll: () => {}
		} as never
	})
	// a new connection holds back events until the server has sent what waited
	await pause(0)
	sock.ev.flush()
	const peer = makePeer()
	await sock.signalRepository.injectE2ESession({ jid: PEER, session: peer.bundle })
	const sent: BinaryNode[] = []
	;(sock.ws as unknown as FakeSocketClient).onNode = node => {
		if (node.tag === 'message') sent.push(...encryptedParts(node))
	}

	return {
		sock,
		creds,
		warnings,
		saveCreds: store.saveCreds,
		/** Baileys saves new pre-keys in a transaction, and reports them from in there with `creds.update` */
		makePreKey: {
			'a retry receipt': () =>
				sock.sendRetryRequest(
					{ tag: 'message', attrs: { from: PEER, id: `RETRY-${Math.random()}`, type: 'text', t: '1700000000' } },
					true
				),
			'an upload': () => sock.uploadPreKeys(2)
		},
		/** what the other side reads, after `count` messages */
		readSent: async (count: number) => {
			for (let i = 0; i < 100 && sent.length < count; i++) await pause(10)
			const texts: unknown[] = []
			for (const enc of sent.splice(0)) texts.push(await peer.read(enc))
			return texts
		},
		savedKeys: (type: 'app-state-sync-version' | 'session', id: string) => store.state.keys.get(type, [id]),
		teardown: async () => {
			await sock.end(undefined)
			await pause(20)
			await store.close?.()
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
		}
	}
}

type Bot = Awaited<ReturnType<typeof setup>>
type Source = keyof Bot['makePreKey']
const sources: Source[] = ['a retry receipt', 'an upload']

/** the ways a bot hears about an event */
const listen: Record<string, (bot: Bot, event: 'creds.update' | 'messages.upsert', run: () => unknown) => void> = {
	on: ({ sock }, event, run) => sock.ev.on(event, () => void run()),
	process: ({ sock }, event, run) => void sock.ev.process(async events => void (events[event] && (await run())))
}

const once = (run: () => unknown) => {
	let ran = false
	return () => {
		if (ran) return
		ran = true
		return run()
	}
}

describe.each(Object.keys(stores))('work that a listener starts, with the %s store', store => {
	let bot: Bot
	beforeEach(async () => {
		bot = await setup(stores[store]!)
	})
	afterEach(() => bot.teardown())

	/** does the jobs that come in, for as long as the bot runs */
	const makeQueue = () => {
		const jobs: (() => Promise<unknown>)[] = []
		let wake = () => {}

		let isOpen = true
		let start = () => {}

		return {
			started: new Promise<void>(resolve => (start = resolve)),
			add: (job: () => Promise<unknown>) => {
				jobs.push(job)
				wake()
			},
			stop: () => {
				isOpen = false
				wake()
			},
			run: async () => {
				start()
				while (isOpen) {
					await jobs.shift()?.()
					if (!jobs.length) await new Promise<void>(resolve => (wake = resolve))
				}
			}
		}
	}

	const mark = async (id: string) =>
		bot.sock.authState.keys.set({ 'app-state-sync-version': { [id]: { version: 1 } as never } })

	it.each(Object.keys(listen).flatMap(how => sources.map(source => [how, source] as const)))(
		'saves what a queue changes later, with %s and %s',
		async (how, source) => {
			const { sock } = bot
			const queue = makeQueue()
			sock.ev.on('creds.update', () => void bot.saveCreds())
			listen[how]!(bot, 'creds.update', once(queue.run))
			try {
				await bot.makePreKey[source]()
				for (const id of ['one', 'two']) {
					queue.add(() => sock.sendMessage(PEER, { text: id }))
					queue.add(() => mark(id))
				}

				expect(await bot.readSent(2)).toEqual(['one', 'two'])
				await pause(50)
				for (const id of ['one', 'two']) {
					expect(await bot.savedKeys('app-state-sync-version', id)).toMatchObject({ [id]: { version: 1 } })
				}

				expect(bot.warnings).toEqual([])
			} finally {
				queue.stop()
			}
		}
	)

	it.each(Object.keys(listen))('saves what follows a message it sent itself, with %s', async how => {
		const { sock } = bot
		const queue = makeQueue()
		listen[how]!(
			bot,
			'creds.update',
			once(() => sock.sendMessage(PEER, { text: 'hello' }))
		)
		listen[how]!(bot, 'messages.upsert', once(queue.run))
		try {
			await bot.makePreKey['a retry receipt']()
			expect(await bot.readSent(1)).toEqual(['hello'])
			await queue.started
			queue.add(() => mark('later'))
			await pause(50)
			expect(await bot.savedKeys('app-state-sync-version', 'later')).toMatchObject({ later: { version: 1 } })
			expect(bot.warnings).toEqual([])
		} finally {
			queue.stop()
		}
	})

	it('saves what a timer changes', async () => {
		const changed = new Promise<void>(resolve => {
			bot.sock.ev.on(
				'creds.update',
				once(() => setTimeout(() => void mark('timer').then(resolve), 30))
			)
		})
		await bot.makePreKey['a retry receipt']()
		await changed
		expect(await bot.savedKeys('app-state-sync-version', 'timer')).toMatchObject({ timer: { version: 1 } })
	})

	it('hears about every change of a repair outside of its transaction', async () => {
		const { sock } = bot
		const inTransaction: boolean[] = []
		sock.ev.on('creds.update', () => inTransaction.push(sock.authState.keys.isInTransaction()))
		// the server does not know our keys
		await sock.digestKeyBundle()
		// the request, the reserved IDs, the new keys, the upload and its confirmation
		expect(inTransaction).toEqual([false, false, false, false, false])
	})

	it.each(sources)('can wait for a send and for the lock of the transaction of %s', async source => {
		const { sock, creds } = bot
		const steps: string[] = []
		const done = new Promise<void>(resolve => {
			sock.ev.process(async events => {
				if (!events['creds.update'] || steps.length) return
				steps.push('event')
				await sock.sendMessage(PEER, { text: 'from the listener' })
				steps.push('sent')
				await sock.authState.keys.transaction(() => mark('own'), creds.me!.id)
				steps.push('own transaction')
				await bot.makePreKey['a retry receipt']()
				steps.push('pre-key')
				resolve()
			})
		})
		await bot.makePreKey[source]()
		await done
		expect(steps).toEqual(['event', 'sent', 'own transaction', 'pre-key'])
		expect(await bot.readSent(1)).toEqual(['from the listener'])
		expect(await bot.savedKeys('app-state-sync-version', 'own')).toMatchObject({ own: { version: 1 } })
	})

	it.each(sources)('can use the lock of an app that waits for it in a transaction around %s', async source => {
		const { sock, creds } = bot
		// the second key is the one that Baileys uses itself
		for (const key of ['app', creds.me!.id]) {
			const marked = new Promise<void>(resolve => {
				sock.ev.on(
					'creds.update',
					once(() => sock.authState.keys.transaction(() => mark(key), key).then(resolve))
				)
			})
			await sock.authState.keys.transaction(async () => {
				await bot.makePreKey[source]()
				await marked
			}, key)
			expect(await bot.savedKeys('app-state-sync-version', key)).toMatchObject({ [key]: { version: 1 } })
		}
	})
})
