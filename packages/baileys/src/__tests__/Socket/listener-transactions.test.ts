import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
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
const { openSqliteAuthStore } = await import('../../Utils/open-auth-store')
const { decodeBinaryNode, getBinaryNodeChild, jidDecode } = await import('../../WABinary')
const { pair } = await import('../TestUtils/signal-side')
const { proto } = await import('protococktail')

const ME_LID = '123456789012345:4@lid'
const PN = '15550009999@s.whatsapp.net'
const LID = '333333333333333@lid'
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
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 1 },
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
	const saves: unknown[] = []
	;(sock.ws as unknown as FakeSocketClient).onNode = node => {
		if (node.tag === 'message') sent.push(...encryptedParts(node))
	}

	return {
		sock,
		startAtNumber: (jid = PN) => sock.signalRepository.injectE2ESession({ jid, session: peer.bundle }),
		backing: store.state.keys,
		creds,
		warnings,
		saveCreds: () => void saves.push(store.saveCreds()),
		/** Baileys saves new pre-keys in a transaction, and reports them from in there with `creds.update` */
		makePreKey: {
			'a retry receipt': (id = `RETRY-${Math.random()}`) =>
				sock.sendRetryRequest({ tag: 'message', attrs: { from: PEER, id, type: 'text', t: '1700000000' } }, true),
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
			// a save that is still writing needs the folder
			const results = await Promise.allSettled(saves)
			await store.close?.()
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
			expect(results.filter(result => result.status === 'rejected')).toEqual([])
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
			sock.ev.on('creds.update', () => bot.saveCreds())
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

	it.each([false, true])('saves sends from a queue after the app transaction ends (rollback: %s)', async rollback => {
		const { sock } = bot
		const queue = makeQueue()
		const start = sock.authState.keys.transaction(async () => {
			void queue.run()
			await queue.started
			if (rollback) throw new Error('rolled back')
		}, 'app')
		try {
			if (rollback) await expect(start).rejects.toThrow('rolled back')
			else await start
			for (const text of ['first', 'second']) {
				await new Promise<void>((resolve, reject) => {
					queue.add(() => sock.sendMessage(PEER, { text }).then(() => resolve(), reject))
				})
			}

			expect(await bot.readSent(2)).toEqual(['first', 'second'])
		} finally {
			queue.stop()
		}
	})

	it('can start a transaction that locks the session in a queue after the original transaction', async () => {
		const { sock } = bot
		const { keys } = sock.authState
		const queue = makeQueue()
		try {
			await keys.transaction(async () => {
				void queue.run()
				await queue.started
			}, 'app')
			const id = sock.signalRepository.jidToSignalProtocolAddress(PEER)
			const job = async () => {
				if (!keys.transactWith) throw new Error('missing record transactions')
				await keys.transactWith({ records: [{ type: 'session', id }] }, () =>
					sock.sendMessage(PEER, { text: 'locked' })
				)
			}

			await new Promise<void>((resolve, reject) => queue.add(() => job().then(resolve, reject)))
			expect(await bot.readSent(1)).toEqual(['locked'])
		} finally {
			queue.stop()
		}
	})

	const startQueueDuringSave = async () => {
		const { sock, backing } = bot
		const queue = makeQueue()
		let release = () => {}

		const held = new Promise<void>(resolve => (release = resolve))
		const save = backing.set.bind(backing)
		const saving = new Promise<void>(resolve => {
			backing.set = async data => {
				if (data['app-state-sync-version']?.held) {
					resolve()
					await held
				}

				await save(data)
			}
		})
		const app = sock.authState.keys.transaction(async () => {
			void queue.run()
			await queue.started
			await mark('held')
		}, 'app')
		await saving
		return { app, release, queue }
	}

	it('saves a queued message that starts while the original transaction is committing', async () => {
		const { sock } = bot
		const { app, release, queue } = await startQueueDuringSave()
		try {
			const sent = new Promise<void>((resolve, reject) => {
				queue.add(() => sock.sendMessage(PEER, { text: 'first' }).then(() => resolve(), reject))
			})
			await pause(50)
			expect(await bot.readSent(0)).toEqual([])
			release()
			await Promise.all([app, sent])
			await sock.sendMessage(PEER, { text: 'second' })
			expect(await bot.readSent(2)).toEqual(['first', 'second'])
		} finally {
			release()
			queue.stop()
		}
	})

	const checkPair = async (moved: boolean) => {
		const { backing, sock } = bot
		const sessions = await backing.get('session', ['15550009999.0', '333333333333333_1.0'])
		const pairs = await backing.get('lid-mapping', ['15550009999', '333333333333333_reverse'])
		expect(!!sessions['15550009999.0']).toBe(!moved)
		expect(!!sessions['333333333333333_1.0']).toBe(moved)
		expect(pairs['15550009999'] ?? null).toBe(moved ? '333333333333333' : null)
		expect(pairs['333333333333333_reverse'] ?? null).toBe(moved ? '15550009999' : null)
		await sock.sendMessage(PN, { text: 'hello' })
		expect(await bot.readSent(1)).toEqual(['hello'])
	}

	it.each([true, false])('saves a pair learned by a queued job (still committing: %s)', async during => {
		await bot.startAtNumber()
		const { app, release, queue } = await startQueueDuringSave()
		try {
			if (!during) {
				release()
				await app
			}

			const learned = new Promise<void>((resolve, reject) => {
				queue.add(() => bot.sock.learnLIDMappings([{ pn: PN, lid: LID }]).then(resolve, reject))
			})
			await pause(10)
			release()
			await Promise.all([app, learned])
			await checkPair(true)
		} finally {
			release()
			queue.stop()
		}
	})

	it.each([1, 3])('keeps the session with its pair when a list outlives rollback (%s pairs)', async count => {
		const { sock } = bot
		await bot.startAtNumber()
		const extra = [1, 2].map(i => ({ pn: `1555000111${i}@s.whatsapp.net`, lid: `44444444444444${i}@lid` }))
		let pending: Promise<void> | undefined
		await expect(
			sock.authState.keys.transaction(async () => {
				pending = sock.learnLIDMappings([{ pn: PN, lid: LID }, ...extra].slice(0, count))
				throw new Error('stopped')
			}, 'app')
		).rejects.toThrow('stopped')
		await pending
		await checkPair(false)
	})

	it.each([false, true])('finishes a late session move only for a saved pair (rollback: %s)', async rollback => {
		const { sock, backing } = bot
		// Another job establishes the session after the first check, before the app saves the pair.
		let start!: () => void
		const ready = new Promise<void>(resolve => (start = resolve))
		const injected = ready.then(() => bot.startAtNumber())
		sock.signalRepository.pnsWithSession = async () => {
			start()
			await injected
			return []
		}

		let reading!: () => void
		let resume!: () => void
		const started = new Promise<void>(resolve => (reading = resolve))
		const ended = new Promise<void>(resolve => (resume = resolve))
		const get = backing.get.bind(backing)
		backing.get = async (type, ids) => {
			if (type === 'device-list') {
				reading()
				await ended
			}

			return get(type, ids)
		}

		let pending!: Promise<void>
		try {
			const app = sock.authState.keys.transaction(async () => {
				pending = sock.learnLIDMappings([{ pn: PN, lid: LID }])
				await started
				if (rollback) throw new Error('stopped')
			}, 'app')
			if (rollback) await expect(app).rejects.toThrow('stopped')
			else await app
		} finally {
			backing.get = get
			resume()
		}

		await pending
		await checkPair(!rollback)
	})

	const leaveMovePending = async () => {
		const { sock } = bot
		const learn = () => sock.learnLIDMappings([{ pn: PN, lid: LID }])
		sock.signalRepository.pnsWithSession = async () => {
			await bot.startAtNumber()
			return []
		}

		jest.spyOn(sock.signalRepository, 'migrateSession').mockRejectedValueOnce(new Error('store busy'))
		await expect(learn()).rejects.toThrow('store busy')
		return learn
	}

	it('retries a failed move again when the previous retry rolled back', async () => {
		const { sock } = bot
		const learn = await leaveMovePending()
		await expect(
			sock.authState.keys.transaction(async () => {
				await learn()
				throw new Error('stopped')
			}, 'app')
		).rejects.toThrow('stopped')
		await learn()
		await checkPair(true)
	})

	it('retries a late move with the committed pair while another app transaction remaps it', async () => {
		const { sock, backing } = bot
		const learn = await leaveMovePending()
		let reading!: () => void
		let resume!: () => void
		const started = new Promise<void>(resolve => (reading = resolve))
		const held = new Promise<void>(resolve => (resume = resolve))
		const get = backing.get.bind(backing)
		backing.get = async (type, ids) => {
			if (type === 'device-list') {
				reading()
				await held
			}

			return get(type, ids)
		}

		let pending!: Promise<void>
		try {
			await sock.authState.keys.transaction(async () => {
				pending = learn()
				await started
			}, 'first')
			await expect(
				sock.authState.keys.transaction(async () => {
					await sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: PN, lid: '444444444444444@lid' }])
					resume()
					await pending
					throw new Error('stopped')
				}, 'second')
			).rejects.toThrow('stopped')
		} finally {
			backing.get = get
			resume()
		}

		await checkPair(true)
	})

	const endAfterMove = async (rollback: boolean, batch: boolean) => {
		const { sock } = bot
		const pairs = [{ pn: PN, lid: LID }]
		await bot.startAtNumber()
		if (batch) {
			pairs.push({ pn: '15550001111@s.whatsapp.net', lid: '444444444444441@lid' })
			pairs.push({ pn: '15550001112@s.whatsapp.net', lid: '444444444444442@lid' })
			await bot.startAtNumber('15550001112@s.whatsapp.net')
		}

		let moved!: () => void
		let resume!: () => void
		const ready = new Promise<void>(resolve => (moved = resolve))
		const ended = new Promise<void>(resolve => (resume = resolve))
		const { signalRepository } = sock
		const migrate = signalRepository.migrateSession
		signalRepository.migrateSession = async (...args) => {
			const result = await migrate(...args)
			moved()
			await ended
			return result
		}

		let pending!: Promise<void>
		try {
			const app = sock.authState.keys.transaction(async () => {
				pending = sock.learnLIDMappings(pairs)
				await ready
				if (rollback) throw new Error('stopped')
			}, 'app')
			if (rollback) await expect(app).rejects.toThrow('stopped')
			else await app
		} finally {
			signalRepository.migrateSession = migrate
			resume()
		}

		await pending
	}

	it.each([true, false])('finishes the list when the transaction ends after a move (rollback: %s)', async rollback => {
		await endAfterMove(rollback, true)
		await checkPair(true)
		const { backing } = bot
		expect(await backing.get('lid-mapping', ['15550001111', '15550001112'])).toEqual({
			'15550001111': '444444444444441',
			'15550001112': '444444444444442'
		})
		expect((await backing.get('session', ['444444444444442_1.0']))['444444444444442_1.0']).toBeTruthy()
	})

	it('stops if saving the pair after a committed move fails again', async () => {
		const { backing } = bot
		const save = backing.set.bind(backing)
		let attempts = 0
		backing.set = async data => {
			if (data['lid-mapping']) {
				attempts++
				throw new Error('disk full')
			}

			await save(data)
		}

		await expect(endAfterMove(false, false)).rejects.toThrow('disk full')
		expect(attempts).toBe(2)
		backing.set = save
		await bot.sock.learnLIDMappings([{ pn: PN, lid: LID }])
		await checkPair(true)
	})

	it('does not restart a mapping save that was still reading when the app rolled back', async () => {
		const { sock, backing } = bot
		let pending: Promise<void> | undefined
		await expect(
			sock.authState.keys.transaction(async () => {
				pending = sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: '15551112222@s.whatsapp.net', lid: PEER }])
				throw new Error('stopped')
			}, 'app')
		).rejects.toThrow('stopped')
		await pending
		expect((await backing.get('lid-mapping', ['15551112222']))['15551112222']).toBeUndefined()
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

/** This store handles no messages inside a transaction of the app, but what the app started in one can outlive it. */
describe('work that outlives a transaction of the app, with an auth store', () => {
	let bot: Bot
	beforeEach(async () => {
		bot = await setup(async dir => {
			const store = await openSqliteAuthStore({ dbPath: join(dir, 'auth.db'), logger })
			const { state, saveCreds, close } = await store.account('bot')
			pair(state.creds, '5511999999999:4@s.whatsapp.net', ME_LID)
			await saveCreds()
			return {
				state,
				saveCreds,
				close: async () => {
					await close()
					await store.close()
				}
			}
		})
	})
	afterEach(() => bot.teardown())

	const id = '222222222222222_1.0'
	const retry = () => bot.makePreKey['a retry receipt']('SAME')

	it.each<[string, () => Promise<unknown>, (result: unknown) => Promise<void>]>([
		['assertSessions', () => bot.sock.assertSessions([PEER]), async result => expect(result).toBe(false)],
		[
			'createParticipantNodes',
			() => bot.sock.createParticipantNodes([PEER], { extendedTextMessage: { text: 'text' } }),
			async result => expect((result as { nodes: BinaryNode[] }).nodes).toHaveLength(1)
		],
		[
			'sendRetryRequest',
			retry,
			// the second request makes a new session
			async () => {
				expect(await bot.savedKeys('session', id)).toEqual({})
				expect(bot.warnings).toEqual([])
			}
		]
	])('%s works after it', async (name, work, check) => {
		if (name === 'sendRetryRequest') await retry()
		expect(await bot.savedKeys('session', id)).toHaveProperty([id])
		let runInside!: <T>(work: () => T) => T
		await bot.sock.authState.keys.transaction(async () => {
			runInside = AsyncLocalStorage.snapshot()
		}, 'app')
		await check(await runInside(work))
	})
})
