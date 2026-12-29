/// <reference lib="es2021.weakref" />
import { jest } from '@jest/globals'
import type { KeyObject } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { pretendRuntime } from '../TestUtils/runtime'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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

const { DEFAULT_CONNECTION_CONFIG, INITIAL_PREKEY_COUNT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { useMultiFileAuthState } = await import('../../Utils/use-multi-file-auth-state')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

const collectGarbage = () => {
	const { Bun } = globalThis as { Bun?: { gc(force: boolean): void } }
	if (Bun) return Bun.gc(true)
	setFlagsFromString('--expose-gc')
	;(runInNewContext('gc') as () => void)()
}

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

	beforeEach(() => {
		beforeKey = () => {}

		started = 0
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
		jest.restoreAllMocks()
	})

	const makeDir = async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'baileys-pre-keys-'))
		cleanups.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
		return dir
	}

	/** Opens the session in this folder, like a process that starts */
	const open = async (dir: string) => {
		const { state, saveCreds } = await useMultiFileAuthState(dir)
		if (!state.creds.me) {
			state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
			await saveCreds()
		}

		const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
		sock.ev.on('creds.update', () => void saveCreds())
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

		return { sock, state, ws, nodes, uploads, answer, confirmUpload }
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
		session.state.creds.account = {
			details: Buffer.alloc(1),
			accountSignatureKey: Buffer.alloc(32, 1),
			accountSignature: Buffer.alloc(64, 2),
			deviceSignature: Buffer.alloc(64, 3)
		}
		let receiptSent: Promise<unknown> | undefined
		beforeKey = number => {
			if (number !== HALFWAY) return
			const message: BinaryNode = {
				tag: 'message',
				attrs: { from: '200000000000001@lid', id: 'RETRY1', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
			}
			receiptSent = session.sock.sendRetryRequest(message, true)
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
		const timers = jest.spyOn(globalThis, 'setTimeout')
		beforeKey = number => {
			if (number !== HALFWAY) return
			// end the wait soon instead of after 5 seconds
			const [onTimeout] = timers.mock.calls.find(([, delay]) => delay === 5_000)!
			setTimeout(onTimeout, 50)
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

	it('holds nothing of an ended account while a key never comes', async () => {
		const held: Callback[] = []
		beforeKey = (_, callback) => {
			held.push(callback)
			return () => {}
		}

		const run = async () => {
			const keys = { get: async () => ({}), set: async () => {} }
			const creds = initAuthCreds()
			creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
			const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: { creds, keys }, markOnlineOnConnect: false })
			const uploading = sock.uploadPreKeys(COUNT).catch(() => {})
			await nextTurn()
			await sock.end(undefined)
			await uploading
			return new WeakRef(creds)
		}

		const creds = await run()
		for (let i = 0; i < 50 && creds.deref(); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			collectGarbage()
		}

		expect(held.length).toBeGreaterThan(0)
		expect(creds.deref()).toBeUndefined()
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
})
