/// <reference lib="es2021.weakref" />
import { jest } from '@jest/globals'
import type { KeyObject } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { pretendRuntime } from '../TestUtils/runtime'

/** In-memory socket client: is open from the start until it is closed, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	isOpen = true
	get isClosed() {
		return !this.isOpen
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.isOpen = true
	}
	close() {
		this.isOpen = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

// a copy, as Bun changes the module that is already loaded
const crypto = { ...(await import('crypto')) }

type Callback = (error: Error | null, publicKey: KeyObject, privateKey: KeyObject) => void

/** Called before the runtime makes the key with this number, counted over a whole test. Can change what comes back */
let beforeKey: (number: number, callback: Callback) => Callback | void = () => {}

let started = 0
jest.unstable_mockModule('crypto', () => ({
	...crypto,
	generateKeyPair: (type: 'x25519', options: undefined, callback: Callback) =>
		crypto.generateKeyPair(type, options, beforeKey(++started, callback) ?? callback)
}))

const { DEFAULT_CONNECTION_CONFIG, INITIAL_PREKEY_COUNT, UPLOAD_TIMEOUT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve } = await import('../../Utils/crypto')
const { useMultiFileAuthState } = await import('../../Utils/use-multi-file-auth-state')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

const collectGarbage = () => {
	const { Bun } = globalThis as { Bun?: { gc(force: boolean): void } }
	if (Bun) return Bun.gc(true)
	setFlagsFromString('--expose-gc')
	;(runInNewContext('gc') as () => void)()
}

/** Ends the wait for the keys of the runtime, like when it takes too long. Tests can hold a key for longer than that. */
let endWait = () => {}

/** What `setTimeout` does when an upload starts to wait for its keys */
let onWait = () => {}

const realSetTimeout = globalThis.setTimeout
const setTimeoutWithoutLimit = ((callback: () => void, delay?: number, ...rest: []) => {
	if (callback?.name !== 'finish') return realSetTimeout(callback, delay, ...rest)
	onWait()
	endWait = callback
	return realSetTimeout(() => {}, 0)
}) as typeof setTimeout

const COUNT = 200
const HALFWAY = 100

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

const idsFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i)
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

const isUpload = ({ tag, attrs }: BinaryNode) => tag === 'iq' && attrs.type === 'set'
const nextTurn = () => new Promise(resolve => setImmediate(resolve))

const uploadedKeys = (node: BinaryNode) =>
	getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key').map(key => ({
		id: Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3),
		value: hex(getBinaryNodeChild(key, 'value')!.content as Uint8Array)
	}))

describe('pre-keys made on the threads of Bun', () => {
	// Node can make them as well, so the tests cover this there too
	pretendRuntime(process.versions.bun ?? '1.4.4')
	const cleanups: (() => Promise<unknown>)[] = []
	const saves = new Set<Promise<void>>()
	const track = (save: Promise<void>) => {
		saves.add(save)
		void save.finally(() => saves.delete(save))
	}

	let timers: jest.SpiedFunction<typeof setTimeout>

	beforeEach(() => {
		beforeKey = () => {}

		onWait = () => {}

		started = 0
		timers = jest.spyOn(globalThis, 'setTimeout').mockImplementation(setTimeoutWithoutLimit)
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
		jest.restoreAllMocks()
	})

	const makeDir = async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'baileys-pre-keys-'))
		cleanups.push(async () => {
			// a save that still runs needs the folder
			while (saves.size) await Promise.all(saves)
			await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
		})
		return dir
	}

	/** Opens the session in this folder, like a process that starts */
	const open = async (dir: string) => openWith(await useMultiFileAuthState(dir))

	/** Opens another socket on the same credentials and store */
	const openWith = async (auth: Awaited<ReturnType<typeof useMultiFileAuthState>>) => {
		const { state, saveCreds } = auth
		if (!state.creds.me) {
			state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
			await saveCreds()
		}

		const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
		sock.ev.on('creds.update', () => track(saveCreds()))
		cleanups.push(() => sock.end(undefined))
		const ws = sock.ws as unknown as FakeSocketClient
		const nodes = () => Promise.all(ws.sent.map(decodeSentFrame))
		const uploads = async () => (await nodes()).filter(isUpload)

		/** Waits for the upload with this number, then confirms it like the server does */
		const confirmUpload = async (index = 0) => uploadedKeys(await answer(isUpload, index))

		/** Waits for the question with this number that matches, then answers it like the server does */
		const answer = async (match: (node: BinaryNode) => boolean, index = 0, content?: BinaryNode[]) => {
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				const node = (await nodes()).filter(match)[index]
				if (node) {
					const attrs = { id: node.attrs.id!, type: 'result', from: S_WHATSAPP_NET }
					sock.ws.emit(`TAG:${attrs.id}`, { tag: 'iq', attrs, content })
					return node
				}

				await new Promise(resolve => setTimeout(resolve, 5))
			}

			throw new Error('the expected question was not sent')
		}

		return { sock, auth, state, ws, nodes, uploads, answer, confirmUpload }
	}

	type Session = Awaited<ReturnType<typeof open>>

	const savedKeyFiles = async (dir: string) => (await fs.readdir(dir)).filter(name => name.startsWith('pre-key-'))

	/** All keys are different, and the store has the key that the server got under each ID */
	const expectSavedAndUnique = async ({ state }: Session, keys: { id: number; value: string }[]) => {
		const saved = await state.keys.get(
			'pre-key',
			keys.map(({ id }) => `${id}`)
		)
		expect(keys.map(({ id }) => hex(saved[id]!.public))).toEqual(keys.map(({ value }) => value))
		expect(new Set(keys.map(({ value }) => value)).size).toBe(keys.length)
	}

	const uploadAll = async (session: Session, index = 0) => {
		const [keys] = await Promise.all([session.confirmUpload(index), session.sock.uploadPreKeys(COUNT)])
		await expectSavedAndUnique(session, keys)
		return keys.map(({ id }) => id)
	}

	/** Asks a sender for a message again, with a new one-time key of ours */
	const requestRetry = ({ sock, state }: Session) => {
		state.creds.account = {
			details: Buffer.alloc(1),
			accountSignatureKey: Buffer.alloc(32, 1),
			accountSignature: Buffer.alloc(64, 2),
			deviceSignature: Buffer.alloc(64, 3)
		}
		const message: BinaryNode = {
			tag: 'message',
			attrs: { from: '200000000000001@lid', id: 'RETRY1', type: 'text', t: '1700000000' },
			content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
		}
		return sock.sendRetryRequest(message, true)
	}

	const wait = (ms: number) => new Promise(resolve => realSetTimeout(resolve, ms))

	/**
	 * Starts an upload, then a retry receipt after one turn. Returns while both are unfinished: the upload has the lock and
	 * waits for a key. If the receipt ever gets the lock first, it is held in its read, and the upload waits with all keys.
	 */
	const startUploadAndReceipt = async (session: Session, upload: () => Promise<unknown>) => {
		const { keys } = session.state
		const read = keys.get
		let continueReceipt = () => {}

		let isReleased = false
		let hasReceiptLock = false
		const held: (() => void)[] = []
		keys.get = async (type, ids) => {
			if (type === 'pre-key' && ids.length === 1 && !isReleased) {
				hasReceiptLock = true
				await new Promise<void>(resolve => (continueReceipt = resolve))
			}

			return read(type, ids)
		}

		const first = started
		beforeKey = (number, callback) => {
			if (number < first + HALFWAY || hasReceiptLock) return
			return (...made) => void held.push(() => callback(...made))
		}

		const uploading = upload().catch((err: unknown) => err)
		await nextTurn()
		const receipt = requestRetry(session).catch(() => {})
		await wait(50)
		beforeKey = () => {}

		const release = () => {
			for (const callback of held.splice(0)) callback()
		}

		if (hasReceiptLock) {
			release()
			await wait(100)
		}

		return {
			uploading,
			/** lets everything that is held go on, and waits for the two */
			finish: async () => {
				isReleased = true
				release()
				continueReceipt()
				await receipt
				return uploading
			}
		}
	}

	const count0 = [{ tag: 'count', attrs: { value: '0' } }]
	const isCountQuery = ({ tag, attrs, content }: BinaryNode) =>
		tag === 'iq' && attrs.type === 'get' && Array.isArray(content) && content[0]?.tag === 'count'

	it('uploads them with the IDs in order', async () => {
		const session = await open(await makeDir())

		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
		expect(started).toBeGreaterThanOrEqual(COUNT)
		expect(session.state.creds).toMatchObject({ nextPreKeyId: COUNT + 1, firstUnuploadedPreKeyId: COUNT + 1 })
	})

	it.each(['disconnect', 'destroy'] as const)('saves and sends nothing after a %s halfway', async close => {
		const dir = await makeDir()
		const session = await open(dir)
		let closing: Promise<unknown> | undefined
		beforeKey = number => {
			if (number === HALFWAY) closing = session.sock[close]()
		}

		const error = await session.sock.uploadPreKeys(COUNT).catch((err: unknown) => err)
		await closing
		expect(error).toMatchObject({ message: expect.stringContaining('while its pre-keys were made') })
		expect(started).toBeLessThan(COUNT)
		expect(await savedKeyFiles(dir)).toEqual([])
		expect(await session.uploads()).toEqual([])
		expect(session.state.creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })

		// the next socket on this store starts from the same place
		expect(await uploadAll(await open(dir))).toEqual(idsFrom(1, COUNT))
	})

	it('makes the rest with the core when the runtime fails halfway', async () => {
		const session = await open(await makeDir())
		beforeKey = (number, callback) => {
			if (number < HALFWAY) return
			return (_, ...keys) => callback(new Error('no more keys'), ...keys)
		}

		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
		expect(started).toBeLessThan(COUNT)
	})

	it('has nothing on disk when the process is killed halfway', async () => {
		const [dir, killed] = [await makeDir(), await makeDir()]
		const session = await open(dir)
		beforeKey = (number, callback) => {
			if (number !== HALFWAY) return
			// What is on disk now is all that a killed process leaves behind. The rest waits for the copy.
			const copied = fs.cp(dir, killed, { recursive: true })
			return (...made) => void copied.then(() => callback(...made))
		}

		await uploadAll(session)
		expect(await savedKeyFiles(killed)).toEqual([])
		const restarted = await open(killed)
		expect(restarted.state.creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
		expect(await uploadAll(restarted)).toEqual(idsFrom(1, COUNT))
	})

	it('joins an upload that is asked for while the keys are made', async () => {
		const session = await open(await makeDir())
		let second: Promise<void> | undefined
		beforeKey = number => {
			if (number === HALFWAY) second = session.sock.uploadPreKeys(COUNT)
		}

		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
		await second
		expect(second).toBeDefined()
		expect(started).toBe(COUNT)
		expect(await session.uploads()).toHaveLength(1)
	})

	it('gives a retry receipt an ID and a key of its own while the keys are made', async () => {
		const session = await open(await makeDir())
		let receiptSent: Promise<unknown> | undefined
		beforeKey = number => {
			if (number === HALFWAY) receiptSent = requestRetry(session)
		}

		const [keys] = await Promise.all([session.confirmUpload(), session.sock.uploadPreKeys(COUNT)])
		await receiptSent
		const receipt = (await session.nodes()).find(({ tag, attrs }) => tag === 'receipt' && attrs.type === 'retry')
		const key = getBinaryNodeChild(getBinaryNodeChild(receipt, 'keys'), 'key')!
		const receiptKey = {
			id: Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3),
			value: hex(getBinaryNodeChild(key, 'value')!.content as Uint8Array)
		}
		expect(keys).toHaveLength(COUNT)
		const all = [receiptKey, ...keys]
		expect(all.map(({ id }) => id).sort((a, b) => a - b)).toEqual(idsFrom(1, COUNT + 1))
		await expectSavedAndUnique(session, all)
		expect(session.state.creds.nextPreKeyId).toBe(COUNT + 2)
	})

	it('makes them with the core on Node', async () => {
		delete process.versions.bun
		const session = await open(await makeDir())

		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
		expect(started).toBe(0)
	})

	it('makes the rest with the core when a key never comes', async () => {
		const session = await open(await makeDir())
		beforeKey = number => {
			if (number !== HALFWAY) return
			realSetTimeout(endWait, 50)
			return () => {}
		}

		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
	})

	it('does not hold up another account when a key of an ended one never comes', async () => {
		const [ended, other] = [await open(await makeDir()), await open(await makeDir())]
		beforeKey = number => (number === 1 ? () => {} : undefined)
		const error = ended.sock.uploadPreKeys(COUNT).catch((err: unknown) => err)
		await nextTurn()
		await ended.sock.end(undefined)
		expect(await error).toMatchObject({ message: expect.stringContaining('while its pre-keys were made') })

		expect(await uploadAll(other)).toEqual(idsFrom(1, COUNT))
		expect(await other.uploads()).toHaveLength(1)
	})

	it.each(['before', 'after'])('holds nothing of an account that ended %s its keys were saved', async when => {
		// the mock keeps the callbacks, and what they hold
		timers.mockRestore()
		const held: Callback[] = []
		beforeKey = (_, callback) => {
			held.push(callback)
			return () => {}
		}

		const run = async () => {
			const saved: SignalDataSet[] = []
			const keys = { get: async () => ({}), set: async (data: SignalDataSet) => void saved.push(data) }
			const creds = initAuthCreds()
			creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
			const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: { creds, keys }, markOnlineOnConnect: false })
			const uploading = sock.uploadPreKeys(COUNT).catch(() => {})
			await nextTurn()
			// the core makes the rest after a while, and the upload goes on without the key that never comes
			while (when === 'after' && !saved.length) await wait(5)
			await sock.end(undefined)
			await uploading
			return [creds, ...saved.map(data => data['pre-key']![1]!.private)].map(value => new WeakRef(value))
		}

		const refs = await run()
		expect(refs).toHaveLength(when === 'after' ? 2 : 1)
		const kept = () => refs.filter(ref => ref.deref()).length
		for (let i = 0; i < 50 && kept(); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			collectGarbage()
		}

		expect(held.length).toBeGreaterThan(0)
		expect(kept()).toBe(0)
	})

	it('leaves the new connection of the same socket its own upload', async () => {
		const session = await open(await makeDir())
		const { sock } = session
		const interrupted = sock.uploadPreKeys(COUNT).catch((err: unknown) => err)
		await nextTurn()
		await sock.disconnect()
		void sock.connect().catch(() => {})
		const checked = sock.uploadPreKeysToServerIfRequired()
		await session.answer(({ tag, attrs }) => tag === 'iq' && attrs.type === 'get', 0, [
			{ tag: 'count', attrs: { value: '0' } }
		])
		const keys = await session.confirmUpload()
		await checked

		expect(await interrupted).toMatchObject({ message: expect.stringContaining('while its pre-keys were made') })
		expect(keys.map(({ id }) => id)).toEqual(idsFrom(1, INITIAL_PREKEY_COUNT))
		expect(await session.uploads()).toHaveLength(1)
		await expectSavedAndUnique(session, keys)
		expect(session.state.creds.nextPreKeyId).toBe(INITIAL_PREKEY_COUNT + 1)
	})

	it('saves nothing for a repair whose connection was replaced', async () => {
		const dir = await makeDir()
		const session = await open(dir)
		const { sock } = session
		let release = () => {}

		beforeKey = (number, callback) => {
			if (number !== HALFWAY) return
			return (...made) => {
				release = () => callback(...made)
			}
		}

		const repairing = sock.digestKeyBundle().catch((err: unknown) => err)
		await session.answer(node => !!getBinaryNodeChild(node, 'digest'), 0, [
			{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }
		])
		while (started < HALFWAY) await nextTurn()
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.disconnect()
		void sock.connect().catch(() => {})
		release()

		expect(await repairing).toMatchObject({ message: expect.stringContaining('while its pre-keys were made') })
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(await savedKeyFiles(dir)).toEqual([])
		expect(await session.uploads()).toEqual([])
		expect(session.state.creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
	})

	it.each(['end', 'destroy'] as const)(
		'leaves the keys of the next socket alone after %s, with a retry receipt under way',
		async close => {
			const ended = await open(await makeDir())
			const { finish } = await startUploadAndReceipt(ended, () => ended.sock.uploadPreKeys())
			await ended.sock[close](undefined)

			// if the old upload still saves its keys, that takes until the new ones are saved and sent
			const { keys: store } = ended.state
			const write = store.set
			let saveOldKeys = () => {}

			store.set = async data => {
				if (Object.keys(data['pre-key'] ?? {}).length > 1) await new Promise<void>(resolve => (saveOldKeys = resolve))
				return write(data)
			}

			const finished = finish()
			await wait(50)
			store.set = write

			const next = await openWith(ended.auth)
			const [keys] = await Promise.all([next.confirmUpload(), next.sock.uploadPreKeys()])
			saveOldKeys()
			await finished

			expect(keys).toHaveLength(INITIAL_PREKEY_COUNT)
			await expectSavedAndUnique(next, keys)
		}
	)

	it('uploads a whole batch on the new connection after an interrupted smaller one', async () => {
		const session = await open(await makeDir())
		const { sock } = session
		const { finish } = await startUploadAndReceipt(session, () => sock.uploadPreKeys(COUNT))
		await sock.disconnect()
		void sock.connect().catch(() => {})
		const checked = sock.uploadPreKeysToServerIfRequired()
		await session.answer(isCountQuery, 0, count0)
		await wait(20)
		const finished = finish()
		const keys = await session.confirmUpload()
		await Promise.all([checked, finished])

		expect(keys).toHaveLength(INITIAL_PREKEY_COUNT)
		expect(await session.uploads()).toHaveLength(1)
		await expectSavedAndUnique(session, keys)
	})

	it.each(['get', 'set'] as const)('sends one whole batch after a reconnect during a store %s', async call => {
		const session = await open(await makeDir())
		const { sock, state } = session
		const run = state.keys[call] as (...args: unknown[]) => Promise<unknown>
		let isHeld = false
		let release = () => {}

		const held = new Promise<void>(resolve => (release = resolve))
		state.keys[call] = (async (...args: unknown[]) => {
			isHeld = true
			await held
			return run(...args)
		}) as never
		const interrupted = sock.uploadPreKeys(COUNT).catch((err: unknown) => err)
		while (!isHeld) await nextTurn()
		await sock.disconnect()
		void sock.connect().catch(() => {})
		const checked = sock.uploadPreKeysToServerIfRequired()
		await session.answer(isCountQuery, 0, count0)
		await nextTurn()
		release()
		const keys = await session.confirmUpload()
		await checked

		expect(await interrupted).toBeInstanceOf(Error)
		expect(keys.map(({ id }) => id)).toEqual(idsFrom(1, INITIAL_PREKEY_COUNT))
		expect(await session.uploads()).toHaveLength(1)
		await expectSavedAndUnique(session, keys)
	})

	it('shares an upload that already waits for the server with the next connection', async () => {
		const session = await open(await makeDir())
		const { sock } = session
		const uploading = sock.uploadPreKeys(COUNT)
		while (!(await session.uploads()).length) await nextTurn()
		await sock.disconnect()
		void sock.connect().catch(() => {})
		const shared = sock.uploadPreKeys()
		const keys = await session.confirmUpload(1)
		await Promise.all([uploading, shared])

		expect(keys.map(({ id }) => id)).toEqual(idsFrom(1, COUNT))
		expect((await session.uploads()).map(uploadedKeys)).toEqual([keys, keys])
	})

	it('saves nothing for an interrupted repair, with a retry receipt under way', async () => {
		const dir = await makeDir()
		const session = await open(dir)
		const { sock } = session
		const { finish, uploading } = await startUploadAndReceipt(session, async () => {
			const repairing = sock.digestKeyBundle()
			await session.answer(node => !!getBinaryNodeChild(node, 'digest'), 0, [
				{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }
			])
			await repairing
		})
		await sock.disconnect()
		void sock.connect().catch(() => {})
		await finish()

		expect(await uploading).toBeInstanceOf(Error)
		await wait(50)
		// at most the one of the receipt
		expect((await savedKeyFiles(dir)).length).toBeLessThanOrEqual(1)
		expect(session.state.creds.nextPreKeyId).toBeLessThanOrEqual(2)
		expect(await session.uploads()).toEqual([])
	})

	it('does not let an upload from before the connection stand in for the one of the login', async () => {
		const session = await open(await makeDir())
		const { sock } = session
		await sock.disconnect()
		const early = sock.uploadPreKeys(COUNT).catch((err: unknown) => err)
		await nextTurn()
		void sock.connect().catch(() => {})
		const checked = sock.uploadPreKeysToServerIfRequired()
		await session.answer(isCountQuery, 0, count0)
		const keys = await session.confirmUpload()
		await Promise.all([checked, early])

		expect(keys).toHaveLength(INITIAL_PREKEY_COUNT)
		expect(await session.uploads()).toHaveLength(1)
		await expectSavedAndUnique(session, keys)
	})

	it('keeps the keys of two sockets with the same credentials apart', async () => {
		const first = await open(await makeDir())
		const second = await openWith(first.auth)
		const { finish } = await startUploadAndReceipt(second, () => second.sock.uploadPreKeys(COUNT))
		beforeKey = () => {}

		const core = jest.spyOn(Curve, 'generateKeyPair')
		await Promise.all([first.confirmUpload(), first.sock.uploadPreKeys(COUNT)])
		const finished = finish()
		await second.confirmUpload()
		await finished

		// only the one of the retry receipt
		expect(core.mock.calls.length).toBeLessThanOrEqual(1)
	})

	it('leaves nothing behind for the end of the connection when it cannot start', async () => {
		const session = await open(await makeDir())
		onWait = () => {
			throw new Error('no timers')
		}

		const abort = jest.spyOn(AbortController.prototype, 'abort')
		await expect(session.sock.uploadPreKeys(COUNT)).rejects.toThrow('no timers')
		await session.sock.disconnect()
		expect(abort).not.toHaveBeenCalledWith('connection ended')
	})

	it('saves nothing after the upload timed out', async () => {
		const dir = await makeDir()
		const session = await open(dir)
		beforeKey = number => {
			if (number !== HALFWAY) return
			const [onTimeout] = timers.mock.calls.find(([, delay]) => delay === UPLOAD_TIMEOUT)!
			realSetTimeout(onTimeout, 0)
			return () => {}
		}

		await expect(session.sock.uploadPreKeys(COUNT)).rejects.toThrow('Pre-key upload timeout')
		await wait(50)
		expect(await savedKeyFiles(dir)).toEqual([])
		expect(await session.uploads()).toEqual([])
		expect(await uploadAll(session)).toEqual(idsFrom(1, COUNT))
	})
})
