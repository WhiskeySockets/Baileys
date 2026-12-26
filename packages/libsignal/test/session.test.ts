import { describe, expect, it } from '@jest/globals'
import {
	addressToString,
	createAddress,
	decrypt,
	deleteSession,
	encrypt,
	hasSession,
	parseAddress,
	processPreKeyBundle,
	SignalError,
	type SignalStore,
	UntrustedIdentityError
} from '../src/index.js'
import { isLegacySessionRecord } from '../src/session-format.js'
import { Party, read, text } from './helpers.js'

const aliceAddress = createAddress('alice', 1)
const bobAddress = createAddress('bob', 2)

const pair = async () => {
	const alice = new Party('alice')
	const bob = new Party('bob')
	await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
	return { alice, bob }
}

describe('addresses', () => {
	it('round-trips through the string form', () => {
		const address = createAddress('123_1', 5)
		expect(addressToString(address)).toBe('123_1.5')
		expect(parseAddress('123_1.5')).toEqual(address)
	})

	it('rejects names with a dot and bad device ids', () => {
		expect(() => createAddress('a.b', 1)).toThrow(SignalError)
		expect(() => createAddress('a', -1)).toThrow(SignalError)
		expect(() => parseAddress('nodevice')).toThrow(SignalError)
	})
})

describe('sessions', () => {
	it('commits each operation once, under a lock on its rows', async () => {
		const { alice, bob } = await pair()
		alice.commits = []
		alice.locks = []
		const message = await encrypt(alice.store(), bobAddress, text('hi'))

		expect(alice.commits).toHaveLength(1)
		expect(alice.locks).toEqual([
			[
				{ type: 'session', id: 'bob.2' },
				{ type: 'identity', id: 'bob.2' }
			]
		])

		bob.commits = []
		await decrypt(bob.store(), aliceAddress, message)
		expect(bob.commits).toHaveLength(1)
		const [writes] = bob.commits
		expect(Object.keys(writes!.sessions!)).toEqual(['alice.1'])
		expect(writes!.identities!['alice.1']).toEqual(alice.identity.public)
		expect(writes!.preKeys).toEqual({ 1: null })
	})

	it('writes the 6.x JSON shape by default and native bytes on request', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const native = { sessionFormat: 'native' } as const
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1), native)
		expect(alice.sessions.get('bob.2')).toBeInstanceOf(Uint8Array)

		const opener = await encrypt(alice.store(), bobAddress, text('native'), native)
		expect(read(await decrypt(bob.store(), aliceAddress, opener))).toBe('native')
		expect(isLegacySessionRecord(bob.sessions.get('alice.1'))).toBe(true)

		// A native row is read back and, by default, rewritten as JSON.
		const reply = await encrypt(bob.store(), aliceAddress, text('reply'))
		expect(read(await decrypt(alice.store(), bobAddress, reply))).toBe('reply')
		expect(isLegacySessionRecord(alice.sessions.get('bob.2'))).toBe(true)
	})

	it('reports, deletes and re-creates sessions', async () => {
		const { alice } = await pair()
		expect(await hasSession(alice.store(), bobAddress)).toBe(true)
		expect(await hasSession(alice.store(), aliceAddress)).toBe(false)

		await deleteSession(alice.store(), [bobAddress])
		expect(await hasSession(alice.store(), bobAddress)).toBe(false)
		await expect(encrypt(alice.store(), bobAddress, text('x'))).rejects.toMatchObject({ code: 'NO_SESSION' })
	})

	it('serializes concurrent operations on one address without a store transaction', async () => {
		const { alice, bob } = await pair()
		const store: SignalStore = { ...alice.store(), transaction: undefined }
		const messages = await Promise.all(Array.from({ length: 10 }, (_, i) => encrypt(store, bobAddress, text(`m${i}`))))
		const received = []
		for (const message of messages) received.push(read(await decrypt(bob.store(), aliceAddress, message)))
		expect(received).toEqual(Array.from({ length: 10 }, (_, i) => `m${i}`))
	})
})

describe('errors', () => {
	it('refuses an untrusted identity and writes nothing', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		alice.trust = () => false
		const failure = processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
		await expect(failure).rejects.toBeInstanceOf(UntrustedIdentityError)
		await expect(failure).rejects.toMatchObject({ code: 'UNTRUSTED_IDENTITY', address: 'bob.2' })
		expect(alice.commits).toHaveLength(0)
	})

	it('asks about an identity only when it is new or changed', async () => {
		const { alice, bob } = await pair()
		const seen: string[] = []
		bob.trust = address => {
			seen.push(address)
			return true
		}

		await decrypt(bob.store(), aliceAddress, await encrypt(alice.store(), bobAddress, text('one')))
		await decrypt(bob.store(), aliceAddress, await encrypt(alice.store(), bobAddress, text('two')))
		expect(seen).toEqual(['alice.1'])
	})

	it('refuses a prekey message from an untrusted identity without consuming the pre-key', async () => {
		const { alice, bob } = await pair()
		bob.trust = () => false
		const opener = await encrypt(alice.store(), bobAddress, text('hi'))
		await expect(decrypt(bob.store(), aliceAddress, opener)).rejects.toMatchObject({ code: 'UNTRUSTED_IDENTITY' })
		expect(bob.preKeys.has(1)).toBe(true)
		expect(bob.sessions.size).toBe(0)
	})

	it('reports a replayed message as DUPLICATE_MESSAGE', async () => {
		const { alice, bob } = await pair()
		const opener = await encrypt(alice.store(), bobAddress, text('once'))
		await decrypt(bob.store(), aliceAddress, opener)
		const reply = await encrypt(bob.store(), aliceAddress, text('reply'))
		await decrypt(alice.store(), bobAddress, reply)
		await expect(decrypt(alice.store(), bobAddress, reply)).rejects.toMatchObject({ code: 'DUPLICATE_MESSAGE' })
	})

	it('reports a message without a session as NO_SESSION', async () => {
		const { alice, bob } = await pair()
		await decrypt(bob.store(), aliceAddress, await encrypt(alice.store(), bobAddress, text('open')))
		const reply = await encrypt(bob.store(), aliceAddress, text('reply'))
		await expect(decrypt(new Party('stranger').store(), bobAddress, reply)).rejects.toMatchObject({
			code: 'NO_SESSION'
		})
	})

	it('reports an unknown one-time pre-key as MISSING_PRE_KEY', async () => {
		const { alice, bob } = await pair()
		bob.preKeys.delete(1)
		const opener = await encrypt(alice.store(), bobAddress, text('hi'))
		await expect(decrypt(bob.store(), aliceAddress, opener)).rejects.toMatchObject({ code: 'MISSING_PRE_KEY' })
	})

	it('reports garbage as INVALID_MESSAGE', async () => {
		const { alice, bob } = await pair()
		await decrypt(bob.store(), aliceAddress, await encrypt(alice.store(), bobAddress, text('open')))
		const reply = await encrypt(bob.store(), aliceAddress, text('reply'))
		const tampered = new Uint8Array(reply.ciphertext)
		tampered[tampered.length - 1]! ^= 1
		await expect(decrypt(alice.store(), bobAddress, { type: 'msg', ciphertext: tampered })).rejects.toMatchObject({
			code: 'INVALID_MESSAGE'
		})
		await expect(
			decrypt(alice.store(), bobAddress, { type: 'pkmsg', ciphertext: new Uint8Array([0x33, 1, 2]) })
		).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
	})

	it('rejects a bundle whose signature does not verify', async () => {
		const alice = new Party('alice')
		const bundle = new Party('bob').bundle(1)
		bundle.signedPreKey.signature = new Uint8Array(64)
		await expect(processPreKeyBundle(alice.store(), bobAddress, bundle)).rejects.toMatchObject({
			code: 'INVALID_BUNDLE'
		})
	})

	it('keeps store failures as they are and writes nothing', async () => {
		const { alice } = await pair()
		const before = JSON.stringify(alice.sessions.get('bob.2'))
		const store: SignalStore = {
			...alice.store(),
			commit: () => {
				throw new Error('disk full')
			}
		}
		await expect(encrypt(store, bobAddress, text('x'))).rejects.toThrow('disk full')
		expect(JSON.stringify(alice.sessions.get('bob.2'))).toBe(before)
	})

	it('treats an unreadable 6.x row as absent and logs it', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
		bob.sessions.set('alice.1', { _sessions: { broken: { indexInfo: {} } }, version: 'v1' } as never)
		const calls: string[] = []
		const logger = { warn: (_: object, msg: string) => calls.push(msg) }
		const beforeHandshake = () => void calls.push('handshake')

		const opener = await encrypt(alice.store(), bobAddress, text('fresh'))
		expect(read(await decrypt(bob.store(), aliceAddress, opener, { logger, beforeHandshake }))).toBe('fresh')
		expect(calls).toEqual(['stored session is unreadable, treating it as absent', 'handshake'])
	})

	it('treats a 6.x row as absent that turns out to be unreadable only after beforeHandshake', async () => {
		const { alice, bob } = await pair()
		const row = JSON.parse(JSON.stringify(alice.sessions.get('bob.2')))
		for (const session of Object.values<any>(row._sessions)) session.currentRatchet.rootKey = 'AAAA'
		alice.sessions.set('bob.2', row)
		const calls: string[] = []
		const logger = { warn: (_: object, msg: string) => calls.push(msg) }
		const beforeHandshake = () => void calls.push('handshake')

		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(3), { logger, beforeHandshake })
		expect(calls).toEqual(['handshake', 'stored session is unreadable, treating it as absent', 'handshake'])
		const opener = await encrypt(alice.store(), bobAddress, text('fresh'))
		expect(read(await decrypt(bob.store(), aliceAddress, opener))).toBe('fresh')
	})

	it('replaces an unreadable native row with the session of a pkmsg and logs it', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
		bob.sessions.set('alice.1', new Uint8Array([0xff, 0xff, 0xff]))
		const calls: string[] = []
		const logger = { warn: (_: object, msg: string) => calls.push(msg) }
		const beforeHandshake = () => void calls.push('handshake')

		const opener = await encrypt(alice.store(), bobAddress, text('fresh'))
		expect(read(await decrypt(bob.store(), aliceAddress, opener, { logger, beforeHandshake }))).toBe('fresh')
		expect(calls).toEqual(['stored session is unreadable, rebuilding from the prekey message', 'handshake'])
	})

	it('calls beforeHandshake only when a session starts, and waits for it', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const calls: string[] = []
		const options = (name: string) => ({
			beforeHandshake: async () => {
				await new Promise(resolve => setImmediate(resolve))
				// nothing has been calculated or saved yet
				calls.push(`${name} ${alice.sessions.size}${bob.sessions.size}`)
			}
		})
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1), options('bundle'))
		const first = await encrypt(alice.store(), bobAddress, text('one'), options('encrypt'))
		const second = await encrypt(alice.store(), bobAddress, text('two'), options('encrypt'))
		expect(second.type).toBe('pkmsg')
		await decrypt(bob.store(), aliceAddress, first, options('first'))
		await decrypt(bob.store(), aliceAddress, second, options('second'))
		const reply = await encrypt(bob.store(), aliceAddress, text('three'), options('encrypt'))
		expect(read(await decrypt(alice.store(), bobAddress, reply, options('reply')))).toBe('three')
		expect(calls).toEqual(['bundle 00', 'first 10'])
	})

	it('saves nothing when beforeHandshake fails', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const beforeHandshake = () => {
			throw new Error('closed')
		}

		await expect(processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1), { beforeHandshake })).rejects.toThrow(
			'closed'
		)
		expect(alice.commits).toEqual([])
	})

	it('does not take an error of beforeHandshake for an unreadable 6.x row', async () => {
		const { alice, bob } = await pair()
		const before = JSON.stringify(alice.sessions.get('bob.2'))
		alice.commits = []
		let calls = 0
		const beforeHandshake = () => {
			if (++calls === 1) throw new Error('snapshot.legacySession: closed')
		}

		await expect(processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1), { beforeHandshake })).rejects.toThrow(
			'closed'
		)
		expect(calls).toBe(1)
		expect(alice.commits).toEqual([])
		expect(JSON.stringify(alice.sessions.get('bob.2'))).toBe(before)
	})
})
