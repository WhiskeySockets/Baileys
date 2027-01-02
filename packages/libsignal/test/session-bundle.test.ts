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
	generatePreKey,
	generateRegistrationId,
	generateSignedPreKey,
	type PreKeyBundle,
	processPreKeyBundle,
	SignalError,
	UntrustedIdentityError
} from '../src/index.js'
import { fromCoreError } from '../src/errors.js'
import { fromTypedRecord, type LegacyEntryJson } from '../src/legacy-session-codec.js'
import { withCoreAddress } from '../src/lock.js'
import { buildSessionFromBundle, type BundleCryptoOps } from '../src/session-bundle.js'
import { isLegacySessionRecord, toStoredSession, toTypedRecord } from '../src/session-format.js'
import { createX25519PrivateKey } from '../src/session-ratchet.js'
import type { LocalIdentity, SessionStore, SignalWrites, StoredSession } from '../src/store.js'
import { Party, read, text, v6 } from './helpers.js'

const aliceAddr = createAddress('alice', 1)
const bobAddr = createAddress('bob', 2)

const ZERO_SALT = new Uint8Array(32)

/** Deterministic xorshift32 PRNG for repeatable randomized bundle tests. */
const makeRng = (seed: number) => {
	let s = seed >>> 0
	const nextU32 = () => {
		s ^= s << 13
		s ^= s >>> 17
		s ^= s << 5
		return s >>> 0
	}
	const bytes = (n: number) => {
		const out = new Uint8Array(n)
		for (let i = 0; i < n; i++) out[i] = nextU32() & 0xff
		return out
	}
	return { nextU32, bytes }
}

const keyPairFromSeed = (seed32: Uint8Array) => {
	const priv = new Uint8Array(seed32)
	priv[0]! &= 248
	priv[31]! &= 127
	priv[31]! |= 64
	const privObj = createX25519PrivateKey(priv, nodeCrypto)
	const spki = nodeCrypto.createPublicKey(privObj).export({ format: 'der', type: 'spki' }) as Uint8Array
	const pub = new Uint8Array(33)
	pub[0] = 0x05
	pub.set(spki.subarray(12, 44), 1)
	return { pub, priv }
}

/** Reference session built solely from core crypto + core Rust codecs, for byte-for-byte comparison. */
const coreReference = (
	local: LocalIdentity,
	bundle: PreKeyBundle,
	base: { pub: Uint8Array; priv: Uint8Array },
	ratchet: { pub: Uint8Array; priv: Uint8Array }
) => {
	const dh1 = core.calculateAgreement(bundle.signedPreKey.publicKey, local.identityKeyPair.private)
	const dh2 = core.calculateAgreement(bundle.identityKey, base.priv)
	const dh3 = core.calculateAgreement(bundle.signedPreKey.publicKey, base.priv)
	const dh4 = bundle.preKey ? core.calculateAgreement(bundle.preKey.publicKey, base.priv) : undefined
	const input = new Uint8Array(dh4 ? 160 : 128)
	input.fill(0xff, 0, 32)
	input.set(dh1, 32)
	input.set(dh2, 64)
	input.set(dh3, 96)
	if (dh4) input.set(dh4, 128)

	const master = core.hkdf(input, 64, { salt: ZERO_SALT, info: 'WhisperText' })
	const dh5 = core.calculateAgreement(bundle.signedPreKey.publicKey, ratchet.priv)
	const send = core.hkdf(dh5, 64, {
		salt: master.subarray(0, 32),
		info: 'WhisperRatchet'
	})

	const localPub33 =
		local.identityKeyPair.public.length === 33
			? local.identityKeyPair.public
			: Uint8Array.from([0x05, ...local.identityKeyPair.public])

	const typed: core.LegacySessionRecordV1 = {
		sessions: [
			{
				indexKey: base.pub,
				session: {
					registrationId: bundle.registrationId,
					ratchet: {
						keyPair: { public: ratchet.pub, private: ratchet.priv },
						lastRemoteEphemeralKey: bundle.signedPreKey.publicKey,
						previousCounter: 0,
						rootKey: send.subarray(0, 32)
					},
					index: {
						baseKey: base.pub,
						baseKeyRole: 1,
						closedTimestamp: -1,
						usedAtMs: 1,
						createdAtMs: 0,
						remoteIdentityKey: bundle.identityKey
					},
					chains: [
						{
							ratchetKey: ratchet.pub,
							role: 1,
							chainKey: { counter: -1, key: send.subarray(32, 64) },
							messageKeys: []
						},
						{
							ratchetKey: bundle.signedPreKey.publicKey,
							role: 2,
							chainKey: { counter: -1, key: master.subarray(32, 64) },
							messageKeys: []
						}
					],
					pendingPreKey: {
						preKeyId: bundle.preKey?.keyId,
						signedPreKeyId: bundle.signedPreKey.keyId,
						baseKey: base.pub
					}
				}
			}
		]
	}

	const native = core.importLegacySessionRecordV1(typed, {
		identityKey: localPub33,
		registrationId: local.registrationId
	})
	const projected = core.projectLegacySessionRecordV1(native)
	if (projected.status !== 'projected') throw new Error('expected projected legacy session')
	const legacy = fromTypedRecord(projected.record)
	return { native, legacy }
}

const keyOrder = (value: unknown): unknown => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
	return Object.keys(value).map(k => [k, keyOrder((value as Record<string, unknown>)[k])])
}

/** Parses top-level protobuf field numbers, wire types, and byte slices. */
const parseProtoFields = (buf: Uint8Array) => {
	const readVarint = (p: number): [number, number, Uint8Array] => {
		const start = p
		let val = 0
		let shift = 0
		for (;;) {
			const b = buf[p++]!
			val += (b & 0x7f) * 2 ** shift
			if (b < 0x80) return [val, p, buf.subarray(start, p)]
			shift += 7
		}
	}

	const fields: { field: number; wire: number; bytes: Uint8Array }[] = []
	let off = 0
	while (off < buf.length) {
		const [tag, next] = readVarint(off)
		off = next
		const field = tag >>> 3
		const wire = tag & 7
		if (wire === 0) {
			const [, after, raw] = readVarint(off)
			fields.push({ field, wire, bytes: raw })
			off = after
		} else {
			const [len, start] = readVarint(off)
			fields.push({ field, wire, bytes: buf.subarray(start, start + len) })
			off = start + len
		}
	}

	return fields
}

const makeRawStore = (
	local: LocalIdentity,
	initial: {
		session?: StoredSession
		peerIdentity?: Uint8Array
		trusted?: boolean
	} = {}
): { store: SessionStore; commits: SignalWrites[]; trustCalls: number } => {
	const state = {
		session: initial.session as StoredSession | undefined,
		peerIdentity: initial.peerIdentity as Uint8Array | undefined,
		commits: [] as SignalWrites[],
		trustCalls: 0
	}
	const store: SessionStore = {
		getLocalIdentity: () => local,
		loadSession: () => state.session,
		loadIdentity: () => state.peerIdentity,
		loadPreKey: () => undefined,
		loadSignedPreKey: () => undefined,
		isTrustedIdentity: () => {
			state.trustCalls++
			return initial.trusted ?? true
		},
		commit: writes => {
			state.commits.push(writes)
		}
	}
	return {
		store,
		get commits() {
			return state.commits
		},
		get trustCalls() {
			return state.trustCalls
		}
	}
}

const runCoreBundleError = async (local: LocalIdentity, address: typeof bobAddr, bundle: PreKeyBundle) => {
	try {
		await withCoreAddress(address, async handle => {
			try {
				await core.processBundleWithSnapshot(
					{
						identity: {
							public: local.identityKeyPair.public,
							private: local.identityKeyPair.private
						},
						registrationId: local.registrationId,
						projectLegacySession: true
					},
					handle,
					{
						registrationId: bundle.registrationId,
						identityKey: bundle.identityKey,
						preKey: bundle.preKey
							? {
									keyId: bundle.preKey.keyId,
									publicKey: bundle.preKey.publicKey
								}
							: undefined,
						signedPreKey: bundle.signedPreKey
							? {
									keyId: bundle.signedPreKey.keyId,
									publicKey: bundle.signedPreKey.publicKey,
									signature: bundle.signedPreKey.signature
								}
							: (undefined as unknown as PreKeyBundle['signedPreKey'])
					}
				)
			} catch (error) {
				throw fromCoreError(error)
			}
		})
		return undefined
	} catch (error) {
		return error
	}
}

const captureError = async (fn: () => Promise<unknown>): Promise<unknown> => {
	try {
		await fn()
		return undefined
	} catch (error) {
		return error
	}
}

describe('session bundle setup on node:crypto', () => {
	it('matches core byte-for-byte in both native and legacy formats across 300 random bundles', () => {
		const rng = makeRng(0x5eed1234)
		const specialIds = [0, 1, 127, 128, 16383, 16384, 0x7fff_ffff, 0x8000_0000, 0xffff_fffe, 0xffff_ffff]
		const specialSignedIds = [0, 1, 127, 128, 16383, 16384, 0x7fff_ffff]

		for (let i = 0; i < 300; i++) {
			const localKp = keyPairFromSeed(rng.bytes(32))
			const peerId = keyPairFromSeed(rng.bytes(32))
			const peerSpk = keyPairFromSeed(rng.bytes(32))
			const hasOtp = (i & 1) === 0
			const peerOpk = hasOtp ? keyPairFromSeed(rng.bytes(32)) : undefined
			const base = keyPairFromSeed(rng.bytes(32))
			const ratchet = keyPairFromSeed(rng.bytes(32))
			const sig = core.calculateSignature(peerId.priv, peerSpk.pub)

			const useRawLocalPub = i % 5 === 0
			const local: LocalIdentity = {
				identityKeyPair: {
					public: useRawLocalPub ? localKp.pub.subarray(1) : localKp.pub,
					private: localKp.priv
				},
				registrationId: i < specialIds.length ? specialIds[i]! : rng.nextU32()
			}
			const signedKeyId = i < specialSignedIds.length ? specialSignedIds[i]! : rng.nextU32() & 0x7fff_ffff
			const preKeyId = i < specialIds.length ? specialIds[(i + 6) % specialIds.length]! : rng.nextU32()
			const remoteRegId = i < specialIds.length ? specialIds[(i + 9) % specialIds.length]! : rng.nextU32()
			const bundle: PreKeyBundle = {
				registrationId: remoteRegId,
				identityKey: peerId.pub,
				signedPreKey: {
					keyId: signedKeyId,
					publicKey: peerSpk.pub,
					signature: sig
				},
				preKey: peerOpk ? { keyId: preKeyId, publicKey: peerOpk.pub } : undefined
			}
			const peerStored = i % 7 === 0 ? peerId.pub : i % 7 === 1 ? peerId.pub.subarray(1) : undefined

			const deps = {
				generateBaseKeyPair: () => ({
					pub: base.pub,
					privateKey: createX25519PrivateKey(base.priv, nodeCrypto)
				}),
				generateRatchetKeyPair: () => ({
					pub: ratchet.pub,
					priv: ratchet.priv,
					privateKey: createX25519PrivateKey(ratchet.priv, nodeCrypto)
				})
			}

			const expected = coreReference(local, bundle, base, ratchet)
			const actualNative = buildSessionFromBundle(local, peerStored, bundle, 'native', deps)
			const actualLegacy = buildSessionFromBundle(local, peerStored, bundle, 'legacy', deps)

			expect(actualNative).toBeInstanceOf(Uint8Array)
			expect(Buffer.compare(actualNative as Uint8Array, expected.native)).toBe(0)
			expect(actualLegacy).toStrictEqual(expected.legacy)
			expect(keyOrder(actualLegacy)).toStrictEqual(keyOrder(expected.legacy))
		}
	})

	it('matches live core.processBundleWithSnapshot wire layout in native and legacy formats', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: 0xffff_ffff
		}

		for (const [label, regId, spkId, preKeyId] of [
			['zeros-with-otp', 0, 0, 0],
			['zeros-no-otp', 0, 0, undefined],
			['max-i32-spk', 12345, 0x7fff_ffff, 0x7fff_ffff],
			['max-u32-other', 0xffff_ffff, 0x7fff_ffff, 0xffff_ffff]
		] as const) {
			const spk = generateSignedPreKey(bob.identity, spkId)
			const opk = preKeyId !== undefined ? generatePreKey(preKeyId) : undefined
			const bundle: PreKeyBundle = {
				registrationId: regId,
				identityKey: bob.identity.public,
				signedPreKey: {
					keyId: spkId,
					publicKey: spk.keyPair.public,
					signature: spk.signature
				},
				preKey: opk ? { keyId: preKeyId!, publicKey: opk.keyPair.public } : undefined
			}

			const coreNativeOut = await withCoreAddress(bobAddr, handle =>
				core.processBundleWithSnapshot(
					{
						identity: local.identityKeyPair,
						registrationId: local.registrationId,
						projectLegacySession: false
					},
					handle,
					bundle
				)
			)
			const fastNative = buildSessionFromBundle(local, undefined, bundle, 'native') as Uint8Array
			const coreNative = coreNativeOut.changes.session!

			expect(fastNative.length).toBe(coreNative.length)
			const [outerFast] = parseProtoFields(fastNative)
			const [outerCore] = parseProtoFields(coreNative)
			expect(outerFast!.field).toBe(1)
			expect(outerCore!.field).toBe(1)
			const fastFields = parseProtoFields(outerFast!.bytes)
			const coreFields = parseProtoFields(outerCore!.bytes)
			expect(fastFields.map(f => [f.field, f.wire, f.bytes.length])).toStrictEqual(
				coreFields.map(f => [f.field, f.wire, f.bytes.length])
			)
			// All deterministic fields (version, identities, prevCounter, regIds, needsRefresh) match byte-for-byte.
			for (const idx of [0, 1, 2, 4, 8, 9, 10]) {
				expect(Buffer.compare(fastFields[idx]!.bytes, coreFields[idx]!.bytes)).toBe(0)
			}

			// PendingPreKey deterministic fields (preKeyId, signedPreKeyId) match byte-for-byte.
			const fastPending = parseProtoFields(fastFields[7]!.bytes)
			const corePending = parseProtoFields(coreFields[7]!.bytes)
			expect(fastPending.map(f => [f.field, f.wire, f.bytes.length])).toStrictEqual(
				corePending.map(f => [f.field, f.wire, f.bytes.length])
			)
			for (let j = 0; j < fastPending.length; j++) {
				if (fastPending[j]!.field !== 2) {
					expect(Buffer.compare(fastPending[j]!.bytes, corePending[j]!.bytes)).toBe(0)
				}
			}

			const coreLegacyOut = await withCoreAddress(bobAddr, handle =>
				core.processBundleWithSnapshot(
					{
						identity: local.identityKeyPair,
						registrationId: local.registrationId,
						projectLegacySession: true
					},
					handle,
					bundle
				)
			)
			const fastLegacy = buildSessionFromBundle(local, undefined, bundle, 'legacy')!
			const coreLegacy = toStoredSession(coreLegacyOut.changes.legacySession!)
			expect(isLegacySessionRecord(fastLegacy)).toBe(true)
			if (!isLegacySessionRecord(fastLegacy)) throw new Error('expected legacy record')
			const fastEntry = Object.values(fastLegacy._sessions!)[0] as LegacyEntryJson
			const coreEntry = Object.values(coreLegacy._sessions!)[0] as LegacyEntryJson
			expect(Object.keys(fastLegacy)).toStrictEqual(Object.keys(coreLegacy))
			expect(Object.keys(fastEntry)).toStrictEqual(Object.keys(coreEntry))
			expect(Object.keys(fastEntry.pendingPreKey!)).toStrictEqual(Object.keys(coreEntry.pendingPreKey!))
			expect(fastEntry.pendingPreKey!.preKeyId).toBe(coreEntry.pendingPreKey!.preKeyId)
			expect(fastEntry.pendingPreKey!.signedKeyId).toBe(coreEntry.pendingPreKey!.signedKeyId)
			expect(label).toBeTruthy()
		}
	})

	it('sends signed pre-key IDs from 2^31 to the core and matches its session output', async () => {
		for (const spkId of [0x8000_0000, 0xffff_ffff]) {
			for (const sessionFormat of ['legacy', 'native'] as const) {
				const alice = new Party('alice')
				const bob = new Party('bob')
				const spk = generateSignedPreKey(bob.identity, spkId)
				const opk = generatePreKey(1)
				bob.preKeys.set(1, opk.keyPair)
				const bobStore = {
					...bob.store(),
					loadSignedPreKey: (id: number) =>
						id === spkId ? { keyPair: spk.keyPair, signature: spk.signature } : undefined
				}
				const bundle: PreKeyBundle = {
					registrationId: bob.registrationId,
					identityKey: bob.identity.public,
					signedPreKey: { keyId: spkId, publicKey: spk.keyPair.public, signature: spk.signature },
					preKey: { keyId: 1, publicKey: opk.keyPair.public }
				}
				const local: LocalIdentity = {
					identityKeyPair: alice.identity,
					registrationId: alice.registrationId
				}

				expect(buildSessionFromBundle(local, undefined, bundle, sessionFormat)).toBeUndefined()

				await processPreKeyBundle(alice.store(), bobAddr, bundle, { sessionFormat })
				const msg = await encrypt(alice.store(), bobAddr, text(`high-spk-${spkId}-${sessionFormat}`), {
					sessionFormat
				})
				expect(msg.type).toBe('pkmsg')
				expect(read(await decrypt(bobStore, aliceAddr, msg))).toBe(`high-spk-${spkId}-${sessionFormat}`)
			}
		}
	})

	/** `bundle(undefined)` falls back to key 1, so a bundle without a one-time key has to drop it. */
	const bundleWith = (party: Party, preKeyId: number | undefined): PreKeyBundle => {
		const bundle = party.bundle(preKeyId)
		if (preKeyId === undefined) bundle.preKey = undefined
		expect(bundle.preKey?.keyId).toBe(preKeyId)
		return bundle
	}

	it('interoperates with the core directly in both formats, with and without a one-time key', async () => {
		for (const sessionFormat of ['legacy', 'native'] as const) {
			for (const preKeyId of [1, undefined] as const) {
				const alice = new Party('alice')
				const bob = new Party('bob')
				await processPreKeyBundle(alice.store(), bobAddr, bundleWith(bob, preKeyId), { sessionFormat })

				const stored = alice.sessions.get(addressToString(bobAddr))!
				expect(stored instanceof Uint8Array).toBe(sessionFormat === 'native')

				// Encrypt first pkmsg via core directly, decrypt on Bob via core directly, then exchange ratchet turns.
				const aliceSnap = (): core.SignalSnapshot => {
					const row = alice.sessions.get(addressToString(bobAddr))!
					return {
						identity: alice.identity,
						registrationId: alice.registrationId,
						peerIdentity: alice.identities.get(addressToString(bobAddr)),
						...(isLegacySessionRecord(row) ? { legacySession: { record: toTypedRecord(row) } } : { session: row }),
						projectLegacySession: sessionFormat === 'legacy'
					}
				}
				const first = await withCoreAddress(bobAddr, handle =>
					core.encryptWithSnapshot(aliceSnap(), handle, text('hello via core'))
				)
				expect(first.messageType).toBe(3)
				if (sessionFormat === 'legacy') {
					alice.sessions.set(addressToString(bobAddr), toStoredSession(first.changes.legacySession!))
				} else {
					alice.sessions.set(addressToString(bobAddr), new Uint8Array(first.changes.session!))
				}

				const bobPlain = await decrypt(bob.store(), aliceAddr, {
					type: 'pkmsg',
					ciphertext: first.ciphertext
				})
				expect(read(bobPlain)).toBe('hello via core')
				if (preKeyId !== undefined) expect(bob.preKeys.has(preKeyId)).toBe(false)

				// Bob replies and Alice decrypts + ratchets back and forth via libsignal.
				for (let turn = 0; turn < 4; turn++) {
					const bobMsg = await encrypt(bob.store(), aliceAddr, text(`bob-${turn}`), { sessionFormat })
					expect(bobMsg.type).toBe('msg')
					expect(read(await decrypt(alice.store(), bobAddr, bobMsg, { sessionFormat }))).toBe(`bob-${turn}`)

					const aliceMsg = await encrypt(alice.store(), bobAddr, text(`alice-${turn}`), { sessionFormat })
					expect(aliceMsg.type).toBe('msg')
					expect(
						read(
							await decrypt(bob.store(), aliceAddr, aliceMsg, {
								sessionFormat
							})
						)
					).toBe(`alice-${turn}`)
				}
			}
		}
	})

	it('interoperates with libsignal-node 6.0.1 in both directions and when 6.x loads the created row', async () => {
		const addr6 = (a: { name: string; deviceId: number }) => new v6.ProtocolAddress(a.name, a.deviceId)
		for (const preKeyId of [2, undefined] as const) {
			// Case 1: 7.x sets up session -> 6.x loads the stored row to encrypt the opener -> 7.x Bob decrypts and both ratchet.
			const alice = new Party('alice')
			const bob = new Party('bob')
			await processPreKeyBundle(alice.store(), bobAddr, bundleWith(bob, preKeyId), {
				sessionFormat: 'legacy'
			})

			const aliceCipher6 = new v6.SessionCipher(alice.storage6(), addr6(bobAddr))
			const enc6 = await aliceCipher6.encrypt(Buffer.from('opener from v6 using fast row'))
			expect(enc6.type).toBe(3)
			const opener: EncryptedMessage = {
				type: 'pkmsg',
				ciphertext: new Uint8Array(enc6.body)
			}
			expect(read(await decrypt(bob.store(), aliceAddr, opener))).toBe('opener from v6 using fast row')

			const reply = await encrypt(bob.store(), aliceAddr, text('reply from 7'))
			const replyPlain = await aliceCipher6.decryptWhisperMessage(Buffer.from(reply.ciphertext))
			expect(Buffer.from(replyPlain).toString()).toBe('reply from 7')

			for (let i = 0; i < 3; i++) {
				const a2b = await aliceCipher6.encrypt(Buffer.from(`v6->7 #${i}`))
				expect(a2b.type).toBe(1)
				expect(
					read(
						await decrypt(bob.store(), aliceAddr, {
							type: 'msg',
							ciphertext: new Uint8Array(a2b.body)
						})
					)
				).toBe(`v6->7 #${i}`)
				const b2a = await encrypt(bob.store(), aliceAddr, text(`7->v6 #${i}`))
				expect(Buffer.from(await aliceCipher6.decryptWhisperMessage(Buffer.from(b2a.ciphertext))).toString()).toBe(
					`7->v6 #${i}`
				)
			}

			// Case 2: 7.x Alice sets up session and talks directly to 6.x Bob.
			const a2 = new Party('alice2')
			const b2 = new Party('bob2')
			await processPreKeyBundle(a2.store(), bobAddr, bundleWith(b2, preKeyId), {
				sessionFormat: 'legacy'
			})
			const b2Cipher6 = new v6.SessionCipher(b2.storage6(), addr6(aliceAddr))

			const m1 = await encrypt(a2.store(), bobAddr, text('7 to 6'))
			expect(m1.type).toBe('pkmsg')
			expect(Buffer.from(await b2Cipher6.decryptPreKeyWhisperMessage(Buffer.from(m1.ciphertext))).toString()).toBe(
				'7 to 6'
			)
			const r1 = await b2Cipher6.encrypt(Buffer.from('6 to 7'))
			expect(
				read(
					await decrypt(a2.store(), bobAddr, {
						type: 'msg',
						ciphertext: new Uint8Array(r1.body)
					})
				)
			).toBe('6 to 7')
			const m2 = await encrypt(a2.store(), bobAddr, text('7 to 6 again'))
			expect(m2.type).toBe('msg')
			expect(Buffer.from(await b2Cipher6.decryptWhisperMessage(Buffer.from(m2.ciphertext))).toString()).toBe(
				'7 to 6 again'
			)
		}
	})

	it('verifies the signature in the core before making or importing any key', () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: alice.registrationId
		}
		const calls: string[] = []
		const spyCrypto: BundleCryptoOps = {
			createHash: (...args: Parameters<typeof nodeCrypto.createHash>) => {
				calls.push('createHash')
				return nodeCrypto.createHash(...args)
			},
			createPrivateKey: (...args: Parameters<typeof nodeCrypto.createPrivateKey>) => {
				calls.push('createPrivateKey')
				return nodeCrypto.createPrivateKey(...args)
			},
			createPublicKey: (...args: Parameters<typeof nodeCrypto.createPublicKey>) => {
				calls.push('createPublicKey')
				return nodeCrypto.createPublicKey(...args)
			},
			diffieHellman: ((...args: [Parameters<typeof nodeCrypto.diffieHellman>[0]]) => {
				calls.push('diffieHellman')
				return nodeCrypto.diffieHellman(...args)
			}) as typeof nodeCrypto.diffieHellman,
			generateKeyPairSync: ((...args: Parameters<typeof nodeCrypto.generateKeyPairSync>) => {
				calls.push('generateKeyPairSync')
				return nodeCrypto.generateKeyPairSync(...args)
			}) as typeof nodeCrypto.generateKeyPairSync,
			hkdfSync: (...args: Parameters<typeof nodeCrypto.hkdfSync>) => {
				calls.push('hkdfSync')
				return nodeCrypto.hkdfSync(...args)
			}
		}

		// Bad signature: verifySignature runs first and zero node:crypto functions run.
		const bad = bob.bundle(1)
		const badSig = new Uint8Array(bad.signedPreKey.signature)
		badSig[0]! ^= 1
		const badRes = buildSessionFromBundle(
			local,
			undefined,
			{ ...bad, signedPreKey: { ...bad.signedPreKey, signature: badSig } },
			'legacy',
			{
				crypto: spyCrypto,
				verifySignature: (id, msg, sig) => {
					calls.push('verifySignature')
					return core.verifySignature(id, msg, sig)
				}
			}
		)
		expect(badRes).toBeUndefined()
		expect(calls).toStrictEqual(['verifySignature'])

		// Good signature: verifySignature is still strictly first.
		calls.length = 0
		const okRes = buildSessionFromBundle(local, undefined, bob.bundle(1), 'native', {
			crypto: spyCrypto,
			verifySignature: (id, msg, sig) => {
				calls.push('verifySignature')
				return core.verifySignature(id, msg, sig)
			}
		})
		expect(okRes).toBeInstanceOf(Uint8Array)
		expect(calls[0]).toBe('verifySignature')
		expect(calls.length).toBeGreaterThan(1)
	})

	it('checks trust before storing and delegates existing sessions and identity changes to the core', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: alice.registrationId
		}

		// Untrusted new identity: throws UntrustedIdentityError and writes nothing.
		for (const sessionFormat of ['legacy', 'native'] as const) {
			const untrusted = makeRawStore(local, { trusted: false })
			const err = await captureError(() =>
				processPreKeyBundle(untrusted.store, bobAddr, bob.bundle(1), {
					sessionFormat
				})
			)
			expect(err).toBeInstanceOf(UntrustedIdentityError)
			expect((err as UntrustedIdentityError).code).toBe('UNTRUSTED_IDENTITY')
			expect((err as UntrustedIdentityError).address).toBe(addressToString(bobAddr))
			expect(untrusted.trustCalls).toBe(1)
			expect(untrusted.commits.length).toBe(0)
		}

		// Known matching peerIdentity (33B and 32B): does not re-check trust or rewrite identities.
		for (const storedId of [bob.identity.public, bob.identity.public.subarray(1)]) {
			const known = makeRawStore(local, { peerIdentity: storedId })
			await processPreKeyBundle(known.store, bobAddr, bob.bundle(1), {
				sessionFormat: 'native'
			})
			expect(known.trustCalls).toBe(0)
			expect(known.commits.length).toBe(1)
			expect(known.commits[0]!.identities).toBeUndefined()
			expect(known.commits[0]!.sessions?.[addressToString(bobAddr)]).toBeInstanceOf(Uint8Array)
		}

		// Identity change stays with the core (fast path returns undefined; core clears/checks trust).
		const otherPeer = new Party('other')
		expect(buildSessionFromBundle(local, otherPeer.identity.public, bob.bundle(1), 'legacy')).toBeUndefined()
		const changed = makeRawStore(local, {
			peerIdentity: otherPeer.identity.public,
			trusted: false
		})
		const changedErr = await captureError(() => processPreKeyBundle(changed.store, bobAddr, bob.bundle(1)))
		expect(changedErr).toBeInstanceOf(UntrustedIdentityError)
		expect(changed.commits.length).toBe(0)

		// Existing session stays with the core (archives previous session rather than replacing it).
		await processPreKeyBundle(alice.store(), bobAddr, bob.bundle(1))
		await processPreKeyBundle(alice.store(), bobAddr, bob.bundle(2))
		const row = alice.sessions.get(addressToString(bobAddr))!
		expect(isLegacySessionRecord(row)).toBe(true)
		expect(Object.keys((row as { _sessions: Record<string, unknown> })._sessions).length).toBe(2)
	})

	it('invalidates the local identity KeyObject cache if the private key buffer is mutated in place', async () => {
		const id1 = generateIdentityKeyPair()
		const id2 = generateIdentityKeyPair()
		const mutablePriv = new Uint8Array(id1.private)
		const mutablePub = new Uint8Array(id1.public)
		const alice = new Party('alice')
		alice.identity.private = mutablePriv
		alice.identity.public = mutablePub

		const bob1 = new Party('bob1')
		const bob2 = new Party('bob2')

		// First session populates the WeakMap cache for mutablePriv.
		await processPreKeyBundle(alice.store(), createAddress('bob1', 1), bob1.bundle(1), { sessionFormat: 'native' })
		const msg1 = await encrypt(alice.store(), createAddress('bob1', 1), text('with key 1'), { sessionFormat: 'native' })
		expect(read(await decrypt(bob1.store(), aliceAddr, msg1))).toBe('with key 1')

		// Mutate the SAME Uint8Array buffer in place to id2.
		mutablePriv.set(id2.private)
		mutablePub.set(id2.public)

		await processPreKeyBundle(alice.store(), createAddress('bob2', 1), bob2.bundle(1), { sessionFormat: 'native' })
		const msg2 = await encrypt(alice.store(), createAddress('bob2', 1), text('with key 2'), { sessionFormat: 'native' })
		expect(read(await decrypt(bob2.store(), aliceAddr, msg2))).toBe('with key 2')
		expect(bob2.identities.get(addressToString(aliceAddr))).toEqual(id2.public)
	})

	it('wipes temporary secret buffers and keeps private keys out of Buffer pool', () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: alice.registrationId
		}

		const seenDerBuffers: Uint8Array[] = []
		const seenDhBuffers: Buffer[] = []
		const seenHkdfOutputs: Uint8Array[] = []
		const spyCrypto: BundleCryptoOps = {
			createHash: nodeCrypto.createHash,
			createPrivateKey: (input: Parameters<typeof nodeCrypto.createPrivateKey>[0]) => {
				if (typeof input === 'object' && input !== null && 'key' in input && input.key instanceof Uint8Array) {
					expect(input.key.buffer.byteLength).toBe(48)
					seenDerBuffers.push(input.key)
				}
				return nodeCrypto.createPrivateKey(input)
			},
			createPublicKey: nodeCrypto.createPublicKey,
			diffieHellman: ((opts: { privateKey: nodeCrypto.KeyObject; publicKey: nodeCrypto.KeyObject }) => {
				const out = nodeCrypto.diffieHellman(opts)
				seenDhBuffers.push(out)
				return out
			}) as typeof nodeCrypto.diffieHellman,
			generateKeyPairSync: nodeCrypto.generateKeyPairSync,
			hkdfSync: (...args: Parameters<typeof nodeCrypto.hkdfSync>) => {
				const out = nodeCrypto.hkdfSync(...args)
				seenHkdfOutputs.push(new Uint8Array(out))
				return out
			}
		}

		const res = buildSessionFromBundle(local, undefined, bob.bundle(1), 'native', { crypto: spyCrypto })
		expect(res).toBeInstanceOf(Uint8Array)
		expect(seenDerBuffers.length).toBe(1)
		expect(seenDhBuffers.length).toBe(5)
		expect(seenHkdfOutputs.length).toBe(2)

		const allZero = (b: Uint8Array) => b.every(x => x === 0)
		for (const b of seenDerBuffers) expect(allZero(b)).toBe(true)
		for (const b of seenDhBuffers) expect(allZero(b)).toBe(true)
		for (const b of seenHkdfOutputs) expect(allZero(b)).toBe(true)

		// Also verify cleanup when an error happens mid-way (e.g. hkdfSync throws on second call).
		seenDhBuffers.length = 0
		seenHkdfOutputs.length = 0
		let hkdfCalls = 0
		const failCrypto: BundleCryptoOps = {
			...spyCrypto,
			hkdfSync: (...args: Parameters<typeof nodeCrypto.hkdfSync>) => {
				if (++hkdfCalls === 2) throw new Error('boom')
				const out = nodeCrypto.hkdfSync(...args)
				seenHkdfOutputs.push(new Uint8Array(out))
				return out
			}
		}
		expect(
			buildSessionFromBundle(local, undefined, bob.bundle(1), 'native', {
				crypto: failCrypto
			})
		).toBeUndefined()
		for (const b of seenDhBuffers) expect(allZero(b)).toBe(true)
		for (const b of seenHkdfOutputs) expect(allZero(b)).toBe(true)
	})

	it('matches core error type, code, and message with zero writes on all invalid inputs', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: alice.registrationId
		}
		const base = bob.bundle(1)

		const lowOrderPoints = [
			new Uint8Array(32),
			Uint8Array.from([1, ...new Array(31).fill(0)]),
			Uint8Array.from([
				0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f, 0xc4, 0x6a, 0xda, 0x09,
				0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16, 0x5f, 0x49, 0xb8, 0x00
			]),
			Uint8Array.from([0xec, ...new Array(30).fill(0xff), 0x7f])
		]

		const badSig = new Uint8Array(base.signedPreKey.signature)
		badSig[0]! ^= 1
		const badPrefix = new Uint8Array(base.identityKey)
		badPrefix[0] = 0x04

		const cases: {
			name: string
			local?: LocalIdentity
			address?: typeof bobAddr
			bundle: PreKeyBundle
		}[] = [
			{
				name: 'wrong signature',
				bundle: {
					...base,
					signedPreKey: { ...base.signedPreKey, signature: badSig }
				}
			},
			{
				name: 'short signature',
				bundle: {
					...base,
					signedPreKey: {
						...base.signedPreKey,
						signature: base.signedPreKey.signature.subarray(0, 63)
					}
				}
			},
			{
				name: 'long signature',
				bundle: {
					...base,
					signedPreKey: { ...base.signedPreKey, signature: new Uint8Array(65) }
				}
			},
			{
				name: '32B identityKey',
				bundle: { ...base, identityKey: base.identityKey.subarray(1) }
			},
			{
				name: '31B identityKey',
				bundle: { ...base, identityKey: base.identityKey.subarray(0, 31) }
			},
			{
				name: 'bad prefix identityKey',
				bundle: { ...base, identityKey: badPrefix }
			},
			{
				name: '32B signedPreKey',
				bundle: {
					...base,
					signedPreKey: {
						...base.signedPreKey,
						publicKey: base.signedPreKey.publicKey.subarray(1)
					}
				}
			},
			{
				name: '34B preKey',
				bundle: {
					...base,
					preKey: { keyId: 1, publicKey: new Uint8Array(34).fill(5) }
				}
			},
			{
				name: 'short local priv',
				local: {
					...local,
					identityKeyPair: {
						public: local.identityKeyPair.public,
						private: local.identityKeyPair.private.subarray(0, 31)
					}
				},
				bundle: base
			},
			{
				name: 'invalid address with dot',
				address: { name: 'a.b', deviceId: 1 },
				bundle: base
			}
		]

		// Out-of-range u32 IDs are rejected by buildSessionFromBundle so the core owns validation.
		for (const badId of [-1, 0x1_0000_0000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(buildSessionFromBundle(local, undefined, { ...base, registrationId: badId }, 'legacy')).toBeUndefined()
			expect(
				buildSessionFromBundle(
					local,
					undefined,
					{ ...base, signedPreKey: { ...base.signedPreKey, keyId: badId } },
					'native'
				)
			).toBeUndefined()
			expect(
				buildSessionFromBundle(
					local,
					undefined,
					{
						...base,
						preKey: { keyId: badId, publicKey: base.preKey!.publicKey }
					},
					'legacy'
				)
			).toBeUndefined()
			expect(buildSessionFromBundle({ ...local, registrationId: badId }, undefined, base, 'native')).toBeUndefined()
		}

		for (let i = 0; i < lowOrderPoints.length; i++) {
			const low33 = Uint8Array.from([0x05, ...lowOrderPoints[i]!])
			const lowSig = core.calculateSignature(bob.identity.private, low33)
			cases.push({
				name: `low-order spk #${i}`,
				bundle: {
					...base,
					signedPreKey: { keyId: 1, publicKey: low33, signature: lowSig }
				}
			})
			cases.push({
				name: `low-order opk #${i}`,
				bundle: { ...base, preKey: { keyId: 1, publicKey: low33 } }
			})
			cases.push({
				name: `low-order id #${i}`,
				bundle: { ...base, identityKey: low33 }
			})
		}

		for (const c of cases) {
			const l = c.local ?? local
			const addr = c.address ?? bobAddr
			const expected = await runCoreBundleError(l, addr, c.bundle)
			expect(expected).toBeDefined()

			for (const sessionFormat of ['legacy', 'native'] as const) {
				const raw = makeRawStore(l)
				const actual = await captureError(() => processPreKeyBundle(raw.store, addr, c.bundle, { sessionFormat }))
				if (expected instanceof SignalError) {
					expect(actual).toBeInstanceOf(SignalError)
					expect((actual as SignalError).code).toBe(expected.code)
					expect((actual as SignalError).message).toBe(expected.message)
				} else {
					expect(actual).toStrictEqual(expected)
				}

				expect(raw.commits.length).toBe(0)
			}
		}
	})

	it('falls back cleanly when any node:crypto function is missing or throws, and works without Uint8Array.fromBase64', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const local: LocalIdentity = {
			identityKeyPair: alice.identity,
			registrationId: alice.registrationId
		}
		const bundle = bob.bundle(1)
		const keys: (keyof BundleCryptoOps)[] = [
			'createHash',
			'createPrivateKey',
			'createPublicKey',
			'diffieHellman',
			'generateKeyPairSync',
			'hkdfSync'
		]

		for (const key of keys) {
			const missing = {
				...nodeCrypto,
				[key]: undefined
			} as unknown as BundleCryptoOps
			expect(
				buildSessionFromBundle(local, undefined, bundle, 'legacy', {
					crypto: missing
				})
			).toBeUndefined()
			expect(
				buildSessionFromBundle(local, undefined, bundle, 'native', {
					crypto: missing
				})
			).toBeUndefined()

			const throwing = {
				...nodeCrypto,
				[key]: () => {
					throw new Error(`${key} unavailable`)
				}
			} as unknown as BundleCryptoOps
			expect(
				buildSessionFromBundle(local, undefined, bundle, 'legacy', {
					crypto: throwing
				})
			).toBeUndefined()
			expect(
				buildSessionFromBundle(local, undefined, bundle, 'native', {
					crypto: throwing
				})
			).toBeUndefined()
		}

		// verifySignature missing or throwing also returns undefined cleanly.
		expect(
			buildSessionFromBundle(local, undefined, bundle, 'legacy', {
				verifySignature: undefined as unknown as typeof core.verifySignature
			})
		).toBeUndefined()
		expect(
			buildSessionFromBundle(local, undefined, bundle, 'native', {
				verifySignature: undefined as unknown as typeof core.verifySignature
			})
		).toBeUndefined()
		expect(
			buildSessionFromBundle(local, undefined, bundle, 'legacy', {
				verifySignature: () => {
					throw new Error('verify threw')
				}
			})
		).toBeUndefined()

		// Simulate Node 20/22/24 (no Uint8Array.fromBase64) even when running on Bun.
		const origFromBase64 = (Uint8Array as { fromBase64?: unknown }).fromBase64
		try {
			Object.defineProperty(Uint8Array, 'fromBase64', {
				value: undefined,
				configurable: true,
				writable: true
			})
			for (const format of ['legacy', 'native'] as const) {
				const session = buildSessionFromBundle(local, undefined, bundle, format)
				expect(session).toBeDefined()
				const a = new Party('a')
				a.identity.public = alice.identity.public
				a.identity.private = alice.identity.private
				a.sessions.set(addressToString(bobAddr), session!)
				a.identities.set(addressToString(bobAddr), bob.identity.public)
				const msg = await encrypt(a.store(), bobAddr, text(`no-fromBase64-${format}`), { sessionFormat: format })
				expect(msg.type).toBe('pkmsg')
				const bobCopy = new Party('bobCopy')
				bobCopy.identity.public = bob.identity.public
				bobCopy.identity.private = bob.identity.private
				bobCopy.signedPreKey.keyPair.public = bob.signedPreKey.keyPair.public
				bobCopy.signedPreKey.keyPair.private = bob.signedPreKey.keyPair.private
				bobCopy.preKeys.set(1, bob.preKeys.get(1)!)
				expect(read(await decrypt(bobCopy.store(), aliceAddr, msg))).toBe(`no-fromBase64-${format}`)
			}
		} finally {
			if (origFromBase64 !== undefined) {
				Object.defineProperty(Uint8Array, 'fromBase64', {
					value: origFromBase64,
					configurable: true,
					writable: true
				})
			} else {
				delete (Uint8Array as { fromBase64?: unknown }).fromBase64
			}
		}
	})
})
