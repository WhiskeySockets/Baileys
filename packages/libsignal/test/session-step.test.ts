import { describe, expect, it } from '@jest/globals'
import * as nodeCrypto from 'node:crypto'
import * as core from 'baileys-core'
import {
	addressToString,
	createAddress,
	decrypt,
	encrypt,
	type EncryptedMessage,
	generateIdentityKeyPair,
	processPreKeyBundle,
	type SignalAddress,
	type SignalStore
} from '../src/index.js'
import { fromCoreError } from '../src/errors.js'
import type { LegacyEntryJson } from '../src/legacy-session-codec.js'
import { withCoreAddress } from '../src/lock.js'
import { isLegacySessionRecord, toStoredSession, toTypedRecord } from '../src/session-format.js'
import { advanceSessionNodeCrypto, decodeSignalMessage, hasNodeCrypto } from '../src/session-ratchet.js'
import { stepSession } from '../src/session-step.js'
import { Party, text } from './helpers.js'

const a = createAddress('alice', 1)
const b = createAddress('bob', 2)
type Side = readonly [party: Party, address: SignalAddress]

const pair = async () => {
	const alice = new Party('alice')
	const bob = new Party('bob')
	const sides: [Side, Side] = [
		[alice, a],
		[bob, b]
	]
	await processPreKeyBundle(alice.store(), b, bob.bundle())
	// the first messages set the session up
	for (const [from, to] of [sides, [...sides].reverse(), sides] as [Side, Side][]) {
		await decrypt(to[0].store(), from[1], await encrypt(from[0].store(), to[1], text('open')))
	}

	return { alice, bob, sides }
}

const rowOf = (party: Party, peer: SignalAddress) => {
	const row = party.sessions.get(addressToString(peer))
	if (!isLegacySessionRecord(row)) throw new Error('expected a 6.x row')
	return row
}

const entriesOf = (row: ReturnType<typeof rowOf>) =>
	(Object.values(row._sessions!) as LegacyEntryJson[]).sort((x, y) => x.indexInfo!.used! - y.indexInfo!.used!)

/** What the short way makes of the next message, or undefined. */
const step = (party: Party, peer: SignalAddress, sending: boolean, payload: Uint8Array, row = rowOf(party, peer)) =>
	stepSession(
		row,
		{ identityKeyPair: party.identity, registrationId: party.registrationId },
		party.identities.get(addressToString(peer)),
		sending,
		payload
	)

/** What the full operation makes of the same row. */
const full = async (party: Party, peer: SignalAddress, sending: boolean, payload: Uint8Array) => {
	const snapshot: core.SignalSnapshot = {
		identity: party.identity,
		registrationId: party.registrationId,
		peerIdentity: party.identities.get(addressToString(peer)),
		legacySession: { record: toTypedRecord(rowOf(party, peer)) },
		projectLegacySession: true
	}
	const result = await withCoreAddress(peer, async handle =>
		sending
			? core.encryptWithSnapshot(snapshot, handle, payload)
			: core.decryptWhisperWithSnapshot(snapshot, handle, payload)
	)
	const output = 'ciphertext' in result ? result.ciphertext : result.plaintext
	return { output, row: toStoredSession(result.changes.legacySession!) }
}

/** Bob starts over a few times, always with one of his messages still on its way and a later one there. */
const startOver = async (times = 3) => {
	const { alice, bob, sides } = await pair()
	const late: EncryptedMessage[] = []
	for (let i = 1; i <= times; i++) {
		late.push(await encrypt(bob.store(), a, text(`late ${i}`)))
		await decrypt(alice.store(), b, await encrypt(bob.store(), a, text('later')))
		await processPreKeyBundle(bob.store(), a, alice.bundle(i))
		await decrypt(alice.store(), b, await encrypt(bob.store(), a, text('again')))
		await decrypt(bob.store(), a, await encrypt(alice.store(), b, text('reply')))
		await decrypt(alice.store(), b, await encrypt(bob.store(), a, text('ratchet')))
	}

	return { alice, bob, sides, late }
}

/** Both wait for a message that a later one overtook, in the chain that is in use. */
const overtaken = async () => {
	const { sides, ...rest } = await startOver()
	for (const [from, to] of [sides, [...sides].reverse()] as [Side, Side][]) {
		await encrypt(from[0].store(), to[1], text('overtaken'))
		await decrypt(to[0].store(), from[1], await encrypt(from[0].store(), to[1], text('first')))
		const [, theirs] = Object.values(entriesOf(rowOf(to[0], from[1])).pop()!._chains!).slice(-2)
		expect(Object.keys(theirs!.messageKeys!)).toHaveLength(1)
	}

	return { sides, ...rest }
}

const failing = (party: Party): SignalStore => ({
	...party.store(),
	commit: async () => {
		throw new Error('disk full')
	}
})

// The workspace also tests libsignal against the last published core, which has no short way.
const short = 'advanceSession' in core ? it : it.skip

describe('the next message of an open session', () => {
	short.each([
		['one session', pair],
		['archived sessions', startOver],
		['keys of overtaken messages', overtaken]
	])('gives the same bytes and rows as the full operation, with %s', async (_, open) => {
		const { sides } = await open()
		const lengths = [0, 1, 15, 16, 17, 180, 5000, 40_000]
		for (let i = 0; i < 48; i++) {
			// turns of one to four messages, long enough to push old chains out
			const turn = [1, 2, 4, 3][Math.floor(i / 4) % 4]!
			const [from, to] = Math.floor(i / turn) % 2 ? sides : ([...sides].reverse() as typeof sides)
			const data = new Uint8Array(lengths[i % lengths.length]!).fill(i)
			const sent = step(from[0], to[1], true, data)
			expect(sent).toStrictEqual(await full(from[0], to[1], true, data))
			const message = await encrypt(from[0].store(), to[1], data)
			expect(message).toEqual({ type: 'msg', ciphertext: sent!.output })
			expect(rowOf(from[0], to[1])).toStrictEqual(sent!.row)

			const received = step(to[0], from[1], false, message.ciphertext)!
			const reference = await full(to[0], from[1], false, message.ciphertext)
			expect(received.output).toEqual(data)
			const entry = entriesOf(received.row).pop()!
			const expected = entriesOf(reference.row).pop()!
			if (entry.currentRatchet!.lastRemoteEphemeralKey !== lastRemote(to[0], from[1])) {
				// the reply key is random, and with it the root and our chain
				const { ephemeralKeyPair, rootKey } = expected.currentRatchet!
				const [name, chain] = Object.entries(expected._chains!)[0]!
				const [ourName, ours] = Object.entries(entry._chains!)[0]!
				expect(ourName).toBe(entry.currentRatchet!.ephemeralKeyPair!.pubKey)
				expect(ours.chainKey!.counter).toBe(-1)
				entry._chains = { [name]: chain, ...entry._chains }
				delete entry._chains[ourName]
				Object.assign(entry.currentRatchet!, { ephemeralKeyPair, rootKey })
			}

			expect(received.row).toStrictEqual(reference.row)
			expect(JSON.stringify(received.row)).toBe(JSON.stringify(reference.row))
			expect(await decrypt(to[0].store(), from[1], message)).toEqual(data)
		}
	})

	short('keeps skipped keys until authenticated and promotes a matching archive in the same order', async () => {
		const { alice, bob, late } = await startOver()
		const first = await encrypt(alice.store(), b, text('1'))
		const second = await encrypt(alice.store(), b, text('2'))
		const damaged = new Uint8Array(first.ciphertext)
		damaged[damaged.length - 1]! ^= 1
		const rejects = async (payload: Uint8Array) => {
			const before = JSON.stringify(rowOf(bob, a))
			const expected = await full(bob, a, false, payload).catch(error => fromCoreError(error))
			expect(expected).toBeInstanceOf(Error)
			expect(() => step(bob, a, false, payload)).toThrow(expected as Error)
			expect(JSON.stringify(rowOf(bob, a))).toBe(before)
		}

		await rejects(damaged)
		await rejects(new Uint8Array())
		expect(step(bob, a, false, second.ciphertext)?.output).toEqual(text('2'))
		await decrypt(bob.store(), a, second)
		const third = await encrypt(alice.store(), b, text('3'))
		const [, theirs] = Object.values(entriesOf(step(bob, a, false, third.ciphertext)!.row).pop()!._chains!).slice(-2)
		expect(Object.keys(theirs!.messageKeys!)).toEqual(['0'])
		await rejects(second.ciphertext)
		await rejects(damaged)
		await expect(decrypt(bob.store(), a, second)).rejects.toMatchObject({ code: 'DUPLICATE_MESSAGE' })
		await expect(decrypt(bob.store(), a, { type: 'msg', ciphertext: damaged })).rejects.toMatchObject({
			code: 'INVALID_MESSAGE'
		})
		expect(step(bob, a, false, first.ciphertext)).toStrictEqual(await full(bob, a, false, first.ciphertext))
		expect(await decrypt(bob.store(), a, first)).toEqual(text('1'))
		await rejects(first.ciphertext)
		for (const message of late) {
			const reference = await full(alice, b, false, message.ciphertext)
			expect(step(alice, b, false, message.ciphertext)).toStrictEqual(reference)
			expect(await decrypt(alice.store(), b, message)).toEqual(reference.output)
			expect(JSON.stringify(rowOf(alice, b))).toBe(JSON.stringify(reference.row))
			await expect(decrypt(alice.store(), b, message)).rejects.toMatchObject({ code: 'DUPLICATE_MESSAGE' })
		}
	})

	short('keeps the skipped keys in order, including on earlier chains', async () => {
		const { alice, bob } = await pair()
		const backlog = []
		for (let i = 0; i < 5; i++) backlog.push(await encrypt(alice.store(), b, text(String(i))))
		for (const i of [4, 1, 3, 0, 2]) {
			const message = backlog[i]!
			const reference = await full(bob, a, false, message.ciphertext)
			expect(step(bob, a, false, message.ciphertext)).toStrictEqual(reference)
			expect(await decrypt(bob.store(), a, message)).toEqual(reference.output)
			if (i === 1) {
				await decrypt(alice.store(), b, await encrypt(bob.store(), a, text('reply')))
				await decrypt(bob.store(), a, await encrypt(alice.store(), b, text('new chain')))
			}
		}
	})

	short.each([
		['plain array', (key: Uint8Array) => Array.from(key)],
		['ArrayBuffer', (key: Uint8Array) => Uint8Array.from(key).buffer],
		['Uint8Array', (key: Uint8Array) => Uint8Array.from(key)],
		['Buffer with offset', (key: Uint8Array) => Buffer.concat([Buffer.of(0), key]).subarray(1)]
	] as const)('keeps a session usable when the store returns a peer identity as a %s', async (_, convert) => {
		const { alice, bob } = await pair()
		const store = (party: Party): SignalStore => ({
			...party.store(),
			// JavaScript stores can supply the other byte forms the snapshot reader accepts.
			loadIdentity: id => convert(party.identities.get(id)!) as Uint8Array
		})
		const plaintext = text('same chain')
		const sent = await full(alice, b, true, plaintext)
		const message = await encrypt(store(alice), b, plaintext)
		expect(message.ciphertext).toEqual(sent.output)
		expect(rowOf(alice, b)).toStrictEqual(sent.row)
		const received = await full(bob, a, false, message.ciphertext)
		expect(await decrypt(store(bob), a, message)).toEqual(plaintext)
		expect(rowOf(bob, a)).toStrictEqual(received.row)
	})

	short('accepts a plain byte array as ciphertext with several receiving chains', async () => {
		const { alice, bob } = await pair()
		const plaintext = text('next')
		const message = await encrypt(alice.store(), b, plaintext)
		expect(Object.keys(entriesOf(rowOf(bob, a)).pop()!._chains!).length).toBeGreaterThan(2)
		const expected = await full(bob, a, false, message.ciphertext)
		const ciphertext = Array.from(message.ciphertext) as unknown as Uint8Array
		expect(await decrypt(bob.store(), a, { ...message, ciphertext })).toEqual(plaintext)
		expect(rowOf(bob, a)).toStrictEqual(expected.row)
	})

	short('is left to the full operation when the row or the identity is unusual', async () => {
		const { alice, bob } = await startOver()
		const row = rowOf(alice, b)
		expect(step(alice, b, true, text('m'))).toBeDefined()
		const seed = entriesOf(row)[0]!.currentRatchet!.rootKey!
		const setKeys = (entry: LegacyEntryJson, keys: unknown, counter?: number) => {
			const chain = Object.values(entry._chains!)[1]!
			if (counter) chain.chainKey!.counter = counter
			chain.messageKeys = keys as Record<string, string>
		}

		const many = structuredClone(row)
		setKeys(entriesOf(many)[0]!, Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [i, seed])), 3000)
		expect(step(alice, b, true, text('m'), many)).toBeDefined()
		const changes: ((open: LegacyEntryJson, oldest: LegacyEntryJson) => unknown)[] = [
			open => (open.registrationId = -1),
			open => (open.currentRatchet!.rootKey = 'broken'),
			open => (open.currentRatchet!.previousCounter = -1),
			open => (open.currentRatchet!.ephemeralKeyPair!.privKey = ''),
			open => (open.currentRatchet!.lastRemoteEphemeralKey = open.indexInfo!.baseKey),
			open => (open.indexInfo!.used = 1_700_000_000_000),
			open => (open.indexInfo!.created = 1_700_000_000_000),
			open => (open.indexInfo!.closed = 4),
			open => (open.indexInfo!.remoteIdentityKey = open.indexInfo!.baseKey),
			open => (open.pendingPreKey = { signedKeyId: 1, baseKey: open.indexInfo!.baseKey }),
			open => (Object.values(open._chains!)[0]!.chainKey!.counter = 0xffff_fffe),
			open => (Object.values(open._chains!)[1]!.chainKey!.counter = -2),
			open => (Object.values(open._chains!)[1]!.chainType = 1),
			open => delete Object.values(open._chains!)[1]!.chainKey!.key,
			open => (Object.values(open._chains!)[0]!.messageKeys = { 0: open.currentRatchet!.rootKey! }),
			...[[], null, { 0: 'broken' }, { 0: 5 }, { '00': seed }, { '-1': seed }, { x: seed }, { 9999: seed }].map(
				keys => (_: LegacyEntryJson, oldest: LegacyEntryJson) => setKeys(oldest, keys)
			),
			(_, oldest) => setKeys(oldest, Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [i, seed])), 3000),
			(_, oldest) => (oldest.indexInfo!.closed = -1),
			(_, oldest) => (oldest.indexInfo!.baseKey = oldest.currentRatchet!.lastRemoteEphemeralKey),
			(_, oldest) => (oldest.currentRatchet!.rootKey = 'broken'),
			(_, oldest) => delete oldest.indexInfo,
			(_, oldest) => Object.assign(oldest.indexInfo!, { closed: 2, used: 2 }),
			(_, oldest) => Object.assign(oldest.indexInfo!, { closed: 9, used: 9 }),
			(_, oldest) => Object.assign(oldest, { other: 1 }),
			open => Object.assign(Object.values(open._chains!)[1]!, { other: 1 })
		]
		for (const change of changes) {
			const copy = structuredClone(row)
			const entries = entriesOf(copy)
			change(entries.pop()!, entries[0]!)
			expect([String(change), step(alice, b, true, text('m'), copy)]).toEqual([String(change), undefined])
		}

		expect(step(alice, b, true, text('m'), { ...row, version: undefined })).toBeUndefined()
		expect(step(alice, b, true, text('m'), { ...row, skippedMessageKeyLimit: 2500 })).toBeUndefined()
		alice.identities.set(addressToString(b), alice.identity.public)
		expect(step(alice, b, true, text('m'))).toBeUndefined()
		alice.identities.delete(addressToString(b))
		expect(step(alice, b, true, text('m'))).toBeUndefined()
		expect(bob.sessions.size).toBe(1)
	})

	short('takes up to 40 archived sessions and only own keys of the session map', async () => {
		const { alice, bob } = await startOver(1)
		const row = rowOf(alice, b)
		const [archive, open] = entriesOf(row)
		const withArchives = (count: number) => {
			const sessions: Record<string, LegacyEntryJson> = {}
			for (let i = 1; i <= count; i++) {
				const baseKey = Buffer.from(generateIdentityKeyPair().public).toString('base64')
				sessions[baseKey] = { ...archive, indexInfo: { ...archive!.indexInfo, baseKey, closed: i, used: i } }
			}

			sessions[open!.indexInfo!.baseKey!] = { ...open, indexInfo: { ...open!.indexInfo, used: count + 1 } }
			return { _sessions: sessions, version: 'v1' }
		}

		const message = await encrypt(bob.store(), a, text('m'))
		for (const [sending, payload] of [
			[true, text('m')],
			[false, message.ciphertext]
		] as const) {
			const most = withArchives(40)
			const before = JSON.stringify(most)
			expect(Object.keys(step(alice, b, sending, payload, most)!.row._sessions!)).toHaveLength(41)
			expect(JSON.stringify(most)).toBe(before)
			expect(step(alice, b, sending, payload, withArchives(41))).toBeUndefined()

			const inherited: object = Object.assign(Object.create({ inherited: open }), row._sessions)
			const same = { ...row, _sessions: inherited as typeof row._sessions }
			expect(step(alice, b, sending, payload, same)?.output).toEqual(step(alice, b, sending, payload)!.output)
			const odd = structuredClone(row)
			Object.defineProperty(odd._sessions, '__proto__', { value: open, enumerable: true })
			expect(step(alice, b, sending, payload, odd)).toBeUndefined()
		}
	})

	it('is given out only after its state is saved, and changes nothing when that fails', async () => {
		const { alice, bob } = await pair()
		const before = JSON.stringify(rowOf(alice, b))
		await expect(encrypt(failing(alice), b, text('m'))).rejects.toThrow('disk full')
		expect(JSON.stringify(rowOf(alice, b))).toBe(before)

		const steps: string[] = []
		const store: SignalStore = {
			...alice.store(),
			commit: async writes => {
				await new Promise(resolve => setTimeout(resolve, 20))
				await alice.store().commit(writes)
				steps.push('saved')
			}
		}
		const message = await encrypt(store, b, text('m'))
		steps.push('given out')
		expect(steps).toEqual(['saved', 'given out'])

		const received = JSON.stringify(rowOf(bob, a))
		await expect(decrypt(failing(bob), a, message)).rejects.toThrow('disk full')
		expect(JSON.stringify(rowOf(bob, a))).toBe(received)
		expect(await decrypt(bob.store(), a, message)).toEqual(text('m'))
	})

	short('steps newly injected pendingPreKey sessions identically to the snapshot path', async () => {
		for (const withOneTime of [true, false]) {
			const alice = new Party('alice')
			const bob = new Party('bob')
			const bundle = withOneTime ? bob.bundle() : { ...bob.bundle(), preKey: undefined }
			await processPreKeyBundle(alice.store(), b, bundle)

			const before = structuredClone(rowOf(alice, b))
			const stepped = step(alice, b, true, text('first-pkmsg'), before)
			expect(stepped).toBeDefined()
			expect(stepped!.pkmsg).toBe(true)

			// Compare byte-for-byte against encryptWithSnapshot on the exact same initial state
			const id = addressToString(b)
			const local = await alice.store().getLocalIdentity()
			const peerIdentity = await alice.store().loadIdentity(id)
			const snap = await withCoreAddress(b, handle =>
				core.encryptWithSnapshot(
					{
						identity: { public: local.identityKeyPair.public, private: local.identityKeyPair.private },
						registrationId: local.registrationId,
						projectLegacySession: true,
						peerIdentity: peerIdentity ?? undefined,
						legacySession: { record: toTypedRecord(structuredClone(before)) }
					},
					handle,
					text('first-pkmsg')
				)
			)
			expect(snap.messageType).toBe(3)
			expect(Buffer.from(stepped!.output)).toEqual(Buffer.from(snap.ciphertext))
			expect(JSON.stringify(stepped!.row)).toBe(JSON.stringify(toStoredSession(snap.changes.legacySession!)))

			const msg1 = await encrypt(alice.store(), b, text('first-pkmsg'))
			expect(msg1.type).toBe('pkmsg')
			expect(Buffer.from(msg1.ciphertext)).toEqual(Buffer.from(stepped!.output))
			expect(JSON.stringify(rowOf(alice, b))).toBe(JSON.stringify(stepped!.row))

			const msg2 = await encrypt(alice.store(), b, text('second-pkmsg'))
			expect(msg2.type).toBe('pkmsg')
			expect(await decrypt(bob.store(), a, msg1)).toEqual(text('first-pkmsg'))
			expect(await decrypt(bob.store(), a, msg2)).toEqual(text('second-pkmsg'))
		}
	})

	short('steps an unanswered session without a one-time pre-key, straight from the codec and after JSON', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), b, { ...bob.bundle(), preKey: undefined })
		const saved = rowOf(alice, b)
		const row = structuredClone(saved)
		const [entry] = entriesOf(row)
		// a store that keeps objects still has the field that the codec left undefined
		entry!.pendingPreKey = { preKeyId: undefined, ...entry!.pendingPreKey }
		expect(JSON.stringify(row)).toBe(JSON.stringify(saved))
		const fresh = step(alice, b, true, text('m'), row)
		const again = step(alice, b, true, text('m'), saved)
		expect(fresh?.pkmsg).toBe(true)
		expect(fresh!.output).toEqual(again!.output)
		expect(JSON.stringify(fresh!.row)).toBe(JSON.stringify(again!.row))
	})

	it('leaves an unanswered session without a receiving chain to the full operation', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), b, bob.bundle())
		const row = structuredClone(rowOf(alice, b))
		const [entry] = entriesOf(row)
		// The core stores another key for it, so a step would keep the wrong one.
		delete entry!._chains![entry!.currentRatchet!.lastRemoteEphemeralKey!]
		expect(Object.keys(entry!._chains!)).toHaveLength(1)
		expect(step(alice, b, true, text('m'), row)).toBeUndefined()
	})

	short('accepts cross-realm Uint8Array/Buffer and leaves non-Uint8Array views to the full operation', async () => {
		const vm = await import('node:vm')
		const { alice, bob } = await pair()
		const row = rowOf(alice, b)
		const peer = alice.identities.get(addressToString(b))!
		const local = await alice.store().getLocalIdentity()
		const crossRealm = (bytes: Uint8Array) => {
			const copy = vm.runInNewContext(`new Uint8Array(${bytes.length})`) as Uint8Array
			copy.set(bytes)
			return copy
		}

		// Cross-realm Uint8Array works on the short path and matches the normal path
		const normal = stepSession(row, local, peer, true, text('cross'))
		const fromRealm = stepSession(
			row,
			{
				registrationId: local.registrationId,
				identityKeyPair: {
					public: crossRealm(local.identityKeyPair.public),
					private: crossRealm(local.identityKeyPair.private)
				}
			},
			crossRealm(peer),
			true,
			crossRealm(text('cross'))
		)
		expect(fromRealm).toBeDefined()
		expect(Buffer.from(fromRealm!.output)).toEqual(Buffer.from(normal!.output))
		expect(JSON.stringify(fromRealm!.row)).toBe(JSON.stringify(normal!.row))

		// Non-Uint8Array views must bail out of stepSession (undefined) so the snapshot path decides results/errors
		const int8Peer = new Int8Array(peer.buffer, peer.byteOffset, peer.byteLength)
		const clampedPeer = new Uint8ClampedArray(peer.buffer, peer.byteOffset, peer.byteLength)
		const floatPub = new Float32Array(new ArrayBuffer(36))
		const dataViewPayload = new DataView(text('m').buffer)
		expect(stepSession(row, local, int8Peer as unknown as Uint8Array, true, text('m'))).toBeUndefined()
		expect(stepSession(row, local, clampedPeer as unknown as Uint8Array, true, text('m'))).toBeUndefined()
		expect(
			stepSession(
				row,
				{
					registrationId: local.registrationId,
					identityKeyPair: { public: floatPub as unknown as Uint8Array, private: local.identityKeyPair.private }
				},
				peer,
				true,
				text('m')
			)
		).toBeUndefined()
		expect(stepSession(row, local, peer, true, dataViewPayload as unknown as Uint8Array)).toBeUndefined()

		// End-to-end encrypt() with a Float32Array public identity falls back to the full path and rejects
		const badStore: SignalStore = {
			...alice.store(),
			getLocalIdentity: async () => ({
				registrationId: local.registrationId,
				identityKeyPair: { public: floatPub as unknown as Uint8Array, private: local.identityKeyPair.private }
			})
		}
		await expect(encrypt(badStore, b, text('m'))).rejects.toThrow()
		// Bob still decrypts a valid message after the rejected attempt
		const ok = await encrypt(alice.store(), b, text('still-good'))
		expect(await decrypt(bob.store(), a, ok)).toEqual(text('still-good'))
	})

	short('refuses a low-order X25519 ratchet key in stepSession and decrypt', async () => {
		const { alice, bob } = await pair()
		const buildLowOrderWhisper = (lowByte: number) => {
			const pub = new Uint8Array(33)
			pub[0] = 0x05
			pub[1] = lowByte
			return Buffer.concat([
				Buffer.of(0x33, 0x0a, 33),
				pub,
				Buffer.of(0x10, 0x00, 0x18, 0x00, 0x22, 16),
				Buffer.alloc(16),
				Buffer.alloc(8)
			])
		}

		for (const lowByte of [0, 1]) {
			const payload = buildLowOrderWhisper(lowByte)
			// Either falls back (undefined) or throws; never returns plaintext.
			let stepped: ReturnType<typeof step> | undefined
			try {
				stepped = step(bob, a, false, payload)
			} catch (err) {
				expect(err).toMatchObject({ name: 'SignalError' })
			}

			expect(stepped).toBeUndefined()
			await expect(decrypt(bob.store(), a, { type: 'msg', ciphertext: payload })).rejects.toThrow()
		}
	})

	it.each(['createDecipheriv', 'update', 'final'])(
		'falls back to the core when %s fails while decrypting',
		async part => {
			if (!hasNodeCrypto()) return
			const { alice, bob } = await pair()
			const skippedMsg = await encrypt(alice.store(), b, text('skipped'))
			const currentMsg = await encrypt(alice.store(), b, text('current'))
			const fail = () => {
				throw new Error('unsupported')
			}

			const brokenCrypto = {
				...nodeCrypto,
				createDecipheriv: ((...args: Parameters<typeof nodeCrypto.createDecipheriv>) =>
					part === 'createDecipheriv'
						? fail()
						: Object.assign(nodeCrypto.createDecipheriv(...args), {
								[part]: fail
							})) as unknown as typeof nodeCrypto.createDecipheriv
			}

			const runWithBrokenDecipher = (payload: Uint8Array) => {
				const entry = entriesOf(rowOf(bob, a)).pop()!
				const ratchet = entry.currentRatchet!
				const chains = entry._chains!
				const ours = ratchet.ephemeralKeyPair!.pubKey!
				const theirs = ratchet.lastRemoteEphemeralKey!
				const receiving = chains[theirs]!
				return advanceSessionNodeCrypto(
					false,
					bob.identity.public,
					bob.identities.get(addressToString(a))!,
					[
						ratchet.rootKey!,
						ratchet.ephemeralKeyPair!.privKey!,
						ours,
						chains[ours]!.chainKey!.key!,
						theirs,
						receiving.chainKey!.key!
					],
					[ratchet.previousCounter!, chains[ours]!.chainKey!.counter! + 1, receiving.chainKey!.counter! + 1],
					[],
					payload,
					receiving.messageKeys,
					brokenCrypto
				)
			}

			expect(runWithBrokenDecipher(currentMsg.ciphertext)).toBeUndefined()
			// Decrypting currentMsg populates skippedMsg's key in messageKeys.
			expect(await decrypt(bob.store(), a, currentMsg)).toEqual(text('current'))
			expect(runWithBrokenDecipher(skippedMsg.ciphertext)).toBeUndefined()
			expect(await decrypt(bob.store(), a, skippedMsg)).toEqual(text('skipped'))
		}
	)

	it('refuses invalid wire fields (field 0, wrong wire types) and messages over 16 MiB', async () => {
		const validPub = generateIdentityKeyPair().public
		const fieldBytes = (num: number, bytes: Uint8Array) =>
			Buffer.concat([Buffer.of((num << 3) | 2, bytes.length), Buffer.from(bytes)])
		const mac = Buffer.alloc(8)
		const baseBody = Buffer.concat([
			fieldBytes(1, validPub),
			Buffer.of(0x10, 0x00, 0x18, 0x00),
			fieldBytes(4, Buffer.alloc(16))
		])
		// Valid frame decodes.
		expect(decodeSignalMessage(Buffer.concat([Buffer.of(0x33), baseBody, mac]))).toBeDefined()
		// Field 0 is refused.
		expect(decodeSignalMessage(Buffer.concat([Buffer.of(0x33), Buffer.of(0x00, 0x01), baseBody, mac]))).toBeUndefined()
		// Field 1 with wire type 0 (not 2) is refused.
		expect(
			decodeSignalMessage(Buffer.concat([Buffer.of(0x33), Buffer.of((1 << 3) | 0, 0), baseBody, mac]))
		).toBeUndefined()
		// Field 4 with wire type 0 (not 2) is refused.
		expect(
			decodeSignalMessage(Buffer.concat([Buffer.of(0x33), Buffer.of((4 << 3) | 0, 0), baseBody, mac]))
		).toBeUndefined()
		// Field 2 with wire type 2 (not 0) is refused.
		expect(
			decodeSignalMessage(Buffer.concat([Buffer.of(0x33), fieldBytes(2, Buffer.of(1)), baseBody, mac]))
		).toBeUndefined()
		// Field 3 with wire type 2 (not 0) is refused.
		expect(
			decodeSignalMessage(Buffer.concat([Buffer.of(0x33), fieldBytes(3, Buffer.of(1)), baseBody, mac]))
		).toBeUndefined()

		// Messages over 16 MiB fall back so the core enforces the protobuf size limit.
		const { alice, bob } = await pair()
		const huge = new Uint8Array(16 * 1024 * 1024 + 1)
		expect(step(alice, b, true, huge)).toBeUndefined()
		await expect(encrypt(alice.store(), b, huge)).rejects.toThrow(/protobuf size limit/)
		const frame = (size: number) => {
			const length = [(size & 0x7f) | 0x80, ((size >> 7) & 0x7f) | 0x80, ((size >> 14) & 0x7f) | 0x80, size >> 21]
			const head = [Buffer.of(0x33), fieldBytes(1, validPub), Buffer.of(0x10, 0x00, 0x18, 0x00, 0x22, ...length)]
			return Buffer.concat([...head, Buffer.alloc(size), mac])
		}

		const limit = 16 * 1024 * 1024
		const overhead = frame(limit).length - limit - 1 - mac.length
		expect(decodeSignalMessage(frame(limit - overhead))).toBeDefined()
		expect(decodeSignalMessage(frame(limit - overhead + 1))).toBeUndefined()
	})

	short('matches the core on live row objects and falls back when a row is edited', async () => {
		const { alice, bob } = await pair()
		// Run several turns so older receiver chains accumulate on the live row.
		for (let i = 0; i < 4; i++) {
			const m1 = await encrypt(alice.store(), b, text(`a-${i}`))
			expect(m1.ciphertext.buffer.byteLength).toBe(m1.ciphertext.length)
			const p1 = await decrypt(bob.store(), a, m1)
			expect(p1).toEqual(text(`a-${i}`))
			expect(p1.buffer.byteLength).toBe(p1.length)

			const m2 = await encrypt(bob.store(), a, text(`b-${i}`))
			const p2 = await decrypt(alice.store(), b, m2)
			expect(p2).toEqual(text(`b-${i}`))
			expect(p2.buffer.byteLength).toBe(p2.length)
		}

		// Live row object stored directly in alice.sessions matches full().
		const live = rowOf(alice, b)
		expect(step(alice, b, true, text('live-ok'), live)).toStrictEqual(await full(alice, b, true, text('live-ok')))

		// Editing indexInfo, an older receiver chain, or adding an extra field makes stepSession fall back.
		const entry = entriesOf(live)[0]!
		const origUsed = entry.indexInfo!.used
		entry.indexInfo!.used = 99
		expect(step(alice, b, true, text('mut-used'), live)).toBeUndefined()
		entry.indexInfo!.used = origUsed

		const chainKeys = Object.keys(entry._chains!)
		expect(chainKeys.length).toBeGreaterThan(2)
		const olderChain = entry._chains![chainKeys[1]!]!
		const origOlderType = olderChain.chainType
		olderChain.chainType = 1
		expect(step(alice, b, true, text('mut-older-chain'), live)).toBeUndefined()
		olderChain.chainType = origOlderType
		;(live as Record<string, unknown>).extra = 1
		expect(step(alice, b, true, text('mut-extra'), live)).toBeUndefined()
		delete (live as Record<string, unknown>).extra

		// Restored live row matches full().
		expect(step(alice, b, true, text('live-restored'), live)).toStrictEqual(
			await full(alice, b, true, text('live-restored'))
		)
	})
})

const lastRemote = (party: Party, peer: SignalAddress) =>
	entriesOf(rowOf(party, peer)).pop()!.currentRatchet!.lastRemoteEphemeralKey
