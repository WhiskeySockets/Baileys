import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, KeyPair, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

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
	connect() {
		this.open = true
	}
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
const { makeSocket } = await import('../../Socket/socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { useSqliteAuthState, sqliteDriverLoaders } = await import('../../Utils/use-sqlite-auth-state')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

const driver = process.versions.bun ? 'bun:sqlite' : 'node:sqlite'
const available = await sqliteDriverLoaders[driver]().then(
	() => true,
	() => false
)
const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
	jest.useRealTimers()
	for (const close of cleanup.splice(0).reverse()) await close()
})

const stores = async (sqlite: boolean) => {
	if (sqlite) {
		const folder = await mkdtemp(join(tmpdir(), 'baileys-save-'))
		cleanup.push(() => rm(folder, { recursive: true, force: true }))
		const dbPath = join(folder, 'auth.db')
		const open = async () => {
			const sql = await useSqliteAuthState({ driver, dbPath })
			cleanup.push(sql.close)
			return sql
		}

		const first = await open()
		await first.saveCreds()
		return { creds: first.state.creds, keys: first.state.keys, other: async () => (await open()).state.keys }
	}

	const data = new Map<string, KeyPair>()
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			const result: Record<string, SignalDataTypeMap[typeof type]> = {}
			if (type === 'pre-key') {
				for (const id of ids) {
					const pair = data.get(id)
					if (pair) result[id] = pair as SignalDataTypeMap[typeof type]
				}
			}

			return result
		},
		set: async update => {
			for (const [id, key] of Object.entries(update['pre-key'] ?? {})) {
				if (key) data.set(id, key)
				else data.delete(id)
			}
		}
	}
	return { creds: initAuthCreds(), keys, other: async () => keys }
}

const account = (creds: AuthenticationCreds, keys: SignalKeyStore, autoConnect = true) => {
	const ownCreds = { ...creds, me: { id: '1234567890:1@s.whatsapp.net', name: 'Test' } }
	const socket = makeSocket({
		...DEFAULT_CONNECTION_CONFIG,
		autoConnect,
		auth: { creds: ownCreds, keys },
		transactionOpts: { maxCommitRetries: 3, delayBetweenTriesMs: 400 }
	})
	cleanup.push(() => socket.end(undefined))
	const sent = new Map<string, string>()
	;(socket.ws as unknown as FakeSocketClient).onSend = data => {
		void (async () => {
			const offset = data[0] === 87 && data[1] === 65 ? 7 : 3
			const node: BinaryNode = await decodeBinaryNode(Buffer.from(data.subarray(offset)))
			const list = getBinaryNodeChild(node, 'list')
			for (const key of getBinaryNodeChildren(list, 'key')) {
				const id = String(Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3))
				sent.set(id, Buffer.from(getBinaryNodeChild(key, 'value')!.content as Uint8Array).toString('hex'))
			}

			socket.ws.emit('TAG:' + node.attrs.id, {
				tag: 'iq',
				attrs: { id: node.attrs.id!, type: 'result', from: S_WHATSAPP_NET }
			})
		})()
	}

	return { socket, sent, creds: ownCreds }
}

/** Fails the first save, and counts what the socket asks of the store */
const busyOnce = (keys: SignalKeyStore) => {
	const calls = { reads: 0, saves: 0 }
	const store: SignalKeyStore = {
		get: (type, ids) => {
			calls.reads++
			return keys.get(type, ids)
		},
		set: async data => {
			if (++calls.saves === 1) throw new Error('busy')
			await keys.set(data)
		}
	}
	return { store, calls }
}

/** every key on the server must have its private key in the store */
const expectSaved = async (keys: SignalKeyStore, sent: Map<string, string>) => {
	const disk = await keys.get('pre-key', [...sent.keys()])
	for (const [id, value] of sent) expect(Buffer.from(disk[id]!.public).toString('hex')).toBe(value)
}

describe.each(['get/set', 'SQLite'])('retrying failed pre-key saves on %s', kind => {
	if (kind === 'SQLite' && !available) {
		it.skip('requires a built-in SQLite driver', () => {})
		return
	}

	it.each(['no replacement', 'replacement after retry', 'replacement before retry', 'overlapping sockets'])(
		'%s',
		async timing => {
			const { creds, keys, other } = await stores(kind === 'SQLite')
			jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
			const { store, calls } = busyOnce(keys)
			const first = account(creds, store)
			const old = first.socket.uploadPreKeys(5).then(
				() => true,
				() => false
			)
			await turn()
			expect(calls.saves).toBe(1)
			expect(first.sent.size).toBe(0)
			if (timing === 'replacement before retry') await first.socket.end(undefined)
			const replace = async () => {
				// The replacement has the credentials from before the failed save.
				const next = account(creds, await other())
				await next.socket.uploadPreKeys(5)
				expect(next.sent.size).toBe(5)
				return next
			}

			const isEnded = timing === 'replacement before retry'
			const isOverlap = timing === 'overlapping sockets'
			let next = isEnded || isOverlap ? await replace() : undefined
			jest.advanceTimersByTime(400)
			await turn()
			expect(await old).toBe(!isEnded)
			expect(calls.saves).toBe(isEnded ? 1 : 2)
			// one for the allocation and one before the retry, and one more for the second allocation
			expect(calls.reads).toBe(isEnded ? 1 : isOverlap ? 3 : 2)
			if (timing === 'replacement after retry') {
				await first.socket.end(undefined)
				next = await replace()
			}

			expect(first.sent.size).toBe(isEnded ? 0 : 5)
			// the keys of the other socket are not sent by this one, now or later
			if (isOverlap) await first.socket.uploadPreKeys(5)
			const sent = new Map([...first.sent, ...(next?.sent ?? [])])
			expect(sent.size).toBe(first.sent.size + (next?.sent.size ?? 0))
			await expectSaved(keys, sent)
		}
	)

	it.each([
		['before the retry', true],
		['after the retry', false]
	])('uploads keys on the next connection when the socket reconnects %s', async (_, isBefore) => {
		const { creds, keys } = await stores(kind === 'SQLite')
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const { store, calls } = busyOnce(keys)
		const { socket, sent } = account(creds, store, false)
		socket.connect().catch(() => {})
		const old = socket.uploadPreKeys(5).catch(() => {})
		await turn()
		expect(calls.saves).toBe(1)
		await socket.disconnect()
		if (!isBefore) {
			jest.advanceTimersByTime(400)
			await old
			expect(calls.saves).toBe(1)
		}

		socket.connect().catch(() => {})
		// the login of the new connection waits for an upload that is running
		const next = socket.uploadPreKeys(5)
		jest.advanceTimersByTime(400)
		await next
		await old
		expect(sent.size).toBe(5)
		await expectSaved(keys, sent)
	})
})
