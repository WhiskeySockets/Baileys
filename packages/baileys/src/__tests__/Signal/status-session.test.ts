import { isLegacySessionRecord } from 'libsignal/session-format'
import P from 'pino'
import { proto } from 'protococktail'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { AuthenticationState, SignalDataTypeMap, SignalKeyStoreWithTransaction } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'

function authState(creds = initAuthCreds()) {
	const rows = new Map<string, unknown>()
	let rejectWrites = false
	const auth: AuthenticationState = {
		creds,
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
				const result: { [id: string]: SignalDataTypeMap[T] } = {}
				for (const id of ids) {
					const value = rows.get(`${type}/${id}`)
					if (value !== null && value !== undefined) result[id] = value as SignalDataTypeMap[T]
				}

				return result
			},
			set: async data => {
				if (rejectWrites) throw new Error('authored storage rejection')
				for (const [type, entries] of Object.entries(data))
					for (const [id, value] of Object.entries(entries)) {
						if (value === null || value === undefined) rows.delete(`${type}/${id}`)
						else rows.set(`${type}/${id}`, value)
					}
			}
		}
	}
	auth.keys = addTransactionCapability(auth.keys, P({ level: 'silent' }), {
		maxCommitRetries: 1,
		delayBetweenTriesMs: 0
	})
	return {
		auth,
		rows,
		rejectWrites: (value: boolean) => {
			rejectWrites = value
		}
	}
}

it('decrypts alternating chat and status ratchets from the same identity', async () => {
	const receiver = authState()
	const sender = authState()
	const statusSender = authState(sender.auth.creds)
	const logger = P({ level: 'silent' })
	const receiveRepo = makeLibSignalRepository(receiver.auth, logger)
	const sendRepos = [makeLibSignalRepository(sender.auth, logger), makeLibSignalRepository(statusSender.auth, logger)]
	const receiverJid = '100000000001:1@lid'
	const senderJid = '200000000002:2@s.whatsapp.net'
	const creds = receiver.auth.creds
	for (const repo of sendRepos)
		await repo.injectE2ESession({
			jid: receiverJid,
			session: {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				}
			}
		})
	for (let i = 0; i < 4; i++) {
		const status = i % 2 === 1
		const plaintext = Buffer.from(`authored ${i}`)
		const encrypted = await sendRepos[i % 2]!.encryptMessage({ jid: receiverJid, data: plaintext })
		const decrypted = await receiveRepo.decryptMessage({
			jid: senderJid,
			...encrypted,
			...(status ? { sessionScope: 'status' as const } : {})
		})
		expect(Buffer.from(decrypted)).toEqual(plaintext)
	}

	const address = receiveRepo.jidToSignalProtocolAddress(senderJid)
	expect(receiver.rows.has(`session/${address}`)).toBe(true)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(true)
	const lid = '300000000003:2@lid'
	receiver.rows.set('device-list/200000000002', ['2'])
	expect(await receiveRepo.migrateSession(senderJid, lid)).toEqual({ migrated: 1, skipped: 0, total: 1 })
	const lidAddress = receiveRepo.jidToSignalProtocolAddress(lid)
	expect(receiver.rows.has(`session/${address}`)).toBe(false)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)
	expect(receiver.rows.has(`session/${lidAddress}`)).toBe(true)
	expect(receiver.rows.has(`session/${lidAddress}_status`)).toBe(true)
	await receiveRepo.lidMapping.storeLIDPNMappings([{ pn: senderJid, lid }])
	await receiveRepo.deleteSession([senderJid])
	expect(receiver.rows.has(`session/${lidAddress}`)).toBe(false)
	expect(receiver.rows.has(`session/${lidAddress}_status`)).toBe(false)
	expect(receiver.rows.has(`session/${address}`)).toBe(false)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)
	// Assert the identity remains shared; deleting sessions is not an identity reset.
	expect(receiver.rows.has(`identity-key/${address}`)).toBe(true)
})

/** A sender whose chat session with the receiver began on one-time pre-key 1. */
async function chatSessionOnOneTimePreKey() {
	const receiver = authState()
	const sender = authState()
	const logger = P({ level: 'silent' })
	const receiveRepo = makeLibSignalRepository(receiver.auth, logger)
	const sendRepo = makeLibSignalRepository(sender.auth, logger)
	const receiverJid = '100000000001:1@lid'
	const senderJid = '200000000002:2@lid'
	const creds = receiver.auth.creds
	const preKey = Curve.generateKeyPair()
	receiver.rows.set('pre-key/1', preKey)
	const establish = (keyId = 1) =>
		sendRepo.injectE2ESession({
			jid: receiverJid,
			session: {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				},
				preKey: { keyId, publicKey: generateSignalPubKey(preKey.public) }
			}
		})
	await establish()
	const send = (text: string) => sendRepo.encryptMessage({ jid: receiverJid, data: Buffer.from(text) })
	const opening = await send('authored chat opening')
	expect(opening.type).toBe('pkmsg')
	const decrypted = await receiveRepo.decryptMessage({ jid: senderJid, ...opening })
	expect(Buffer.from(decrypted).toString()).toBe('authored chat opening')
	expect(receiver.rows.has('pre-key/1')).toBe(false)
	const address = receiveRepo.jidToSignalProtocolAddress(senderJid)
	return { receiver, receiveRepo, senderJid, address, send, establish, preKey, sendRepo, receiverJid }
}

it('decrypts a status handshake the sender built on the current chat session', async () => {
	const { receiver, receiveRepo, senderJid, address, send } = await chatSessionOnOneTimePreKey()

	const status = await send('authored status on chat session')
	expect(status.type).toBe('pkmsg')
	const decrypted = await receiveRepo.decryptMessage({ jid: senderJid, ...status, sessionScope: 'status' })
	expect(Buffer.from(decrypted).toString()).toBe('authored status on chat session')
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)

	const next = await send('authored chat after status')
	const chat = await receiveRepo.decryptMessage({ jid: senderJid, ...next })
	expect(Buffer.from(chat).toString()).toBe('authored chat after status')
})

it('keeps the missing pre-key error for a status handshake on another base key', async () => {
	const { receiver, receiveRepo, senderJid, address, send, establish } = await chatSessionOnOneTimePreKey()
	await establish()

	const status = await send('authored status on new handshake')
	expect(status.type).toBe('pkmsg')
	await expect(receiveRepo.decryptMessage({ jid: senderJid, ...status, sessionScope: 'status' })).rejects.toMatchObject(
		{
			code: 'MISSING_PRE_KEY'
		}
	)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)
})

it('keeps the missing pre-key error once a status session exists', async () => {
	const { receiver, receiveRepo, senderJid, address, send } = await chatSessionOnOneTimePreKey()
	const statusRow = { _sessions: {} }
	receiver.rows.set(`session/${address}_status`, statusRow)

	const status = await send('authored status beside a status row')
	await expect(receiveRepo.decryptMessage({ jid: senderJid, ...status, sessionScope: 'status' })).rejects.toMatchObject(
		{
			code: 'MISSING_PRE_KEY'
		}
	)
	expect(receiver.rows.get(`session/${address}_status`)).toBe(statusRow)
})

it.each([false, true])('refuses unsupported scoped decryption with compound=%s', async compound => {
	const { decryptMessageNode } = await import('../../Utils/decode-wa-message')
	const logger = P({ level: 'silent' })
	const repo = makeLibSignalRepository(authState().auth, logger)
	repo.supportsStatusSessions = false
	let called = false
	repo.decryptMessage = async () => {
		called = true
		throw new Error('must not be called')
	}

	const received = decryptMessageNode(
		{
			tag: 'status',
			attrs: { from: 'status@broadcast', participant: '200000000002:2@lid', id: 'authored-unsupported' },
			content: [
				{ tag: 'meta', attrs: { session_scope: 'status' } },
				{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.from('authored') },
				...(compound
					? [{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: Buffer.from('authored failing group') }]
					: [])
			]
		},
		'100000000001@s.whatsapp.net',
		'100000000002@lid',
		repo,
		logger
	)
	await received.decrypt()
	expect(called).toBe(false)
	expect(received.fullMessage.messageStubParameters).toEqual(['Signal repository does not support status sessions'])
})

it('preserves independently established destination sessions during migration in both scopes', async () => {
	const source = authState()
	const peer = authState()
	const repo = makeLibSignalRepository(source.auth, P({ level: 'silent' }))
	const pn = '200000000002:2@s.whatsapp.net'
	const lid = '300000000003:2@lid'
	const creds = peer.auth.creds
	await repo.injectE2ESession({
		jid: pn,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})
	const from = repo.jidToSignalProtocolAddress(pn)
	const to = repo.jidToSignalProtocolAddress(lid)
	source.rows.set('device-list/200000000002', ['2'])
	source.rows.set(`session/${from}_status`, source.rows.get(`session/${from}`))
	// An open destination session in either scope must survive the migration.
	for (const suffix of ['', '_status']) source.rows.set(`session/${to}${suffix}`, source.rows.get(`session/${from}`))
	const before = new Map(source.rows)
	expect(await repo.migrateSession(pn, lid)).toEqual({ migrated: 0, skipped: 1, total: 1 })
	for (const suffix of ['', '_status']) {
		expect(source.rows.get(`session/${to}${suffix}`)).toEqual(before.get(`session/${to}${suffix}`))
		// a copy of the same session
		expect(source.rows.has(`session/${from}${suffix}`)).toBe(false)
	}
})

it('resolves each pairwise address once before admission and keeps lookups outside crypto transactions', async () => {
	const receiver = authState()
	const sender = authState()
	const logger = P({ level: 'silent' })
	const receiveRepo = makeLibSignalRepository(receiver.auth, logger)
	const sendRepo = makeLibSignalRepository(sender.auth, logger)
	const receiverJid = '100000000001:1@s.whatsapp.net'
	const senderJid = '200000000002:2@s.whatsapp.net'
	const resolvedReceiver = '300000000003:1@lid'
	const resolvedSender = '400000000004:2@lid'
	let calls = 0

	for (const [repo, state, resolved] of [
		[sendRepo, sender, resolvedReceiver],
		[receiveRepo, receiver, resolvedSender]
	] as const) {
		repo.lidMapping.getLIDForPN = async () => {
			expect((state.auth.keys as SignalKeyStoreWithTransaction).isInTransaction()).toBe(false)
			calls++
			return resolved
		}
	}

	const creds = receiver.auth.creds
	await sendRepo.injectE2ESession({
		jid: receiverJid,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})
	expect(calls).toBe(1)
	const plaintext = Buffer.from('authored pinned address')
	const encrypted = await sendRepo.encryptMessage({ jid: receiverJid, data: plaintext })
	expect(calls).toBe(2)
	expect(
		Buffer.from(await receiveRepo.decryptMessage({ jid: senderJid, ...encrypted, sessionScope: 'status' }))
	).toEqual(plaintext)
	expect(calls).toBe(3)
	const addr = receiveRepo.jidToSignalProtocolAddress(resolvedSender)
	expect(receiver.rows.has(`session/${addr}_status`)).toBe(true)
	expect(receiver.rows.has(`session/${receiveRepo.jidToSignalProtocolAddress(senderJid)}_status`)).toBe(false)
	expect((await receiveRepo.validateSession(senderJid, 'status')).exists).toBe(true)
	expect((await receiveRepo.validateSession(senderJid)).exists).toBe(false)
})

it.each([false, true])('discovers a later status session after chat migration, hosted=%s', async hosted => {
	const source = authState()
	const peer = authState()
	const repo = makeLibSignalRepository(source.auth, P({ level: 'silent' }))
	const pn = hosted ? '200000000002:99@hosted' : '200000000002:2@s.whatsapp.net'
	const lid = hosted ? '300000000003:99@hosted.lid' : '300000000003:2@lid'
	const creds = peer.auth.creds
	await repo.injectE2ESession({
		jid: pn,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})
	const from = repo.jidToSignalProtocolAddress(pn)
	const to = repo.jidToSignalProtocolAddress(lid)
	const retained = source.rows.get(`session/${from}`)
	source.rows.set('device-list/200000000002', [hosted ? '99' : '2'])
	expect(await repo.migrateSession(pn, lid)).toEqual({ migrated: 1, skipped: 0, total: 1 })
	const migrated = source.rows.get(`session/${to}`)
	source.rows.set(`session/${from}_status`, retained)
	expect(await repo.migrateSession(pn, lid)).toEqual({ migrated: 1, skipped: 0, total: 1 })
	expect(source.rows.has(`session/${from}_status`)).toBe(false)
	expect(source.rows.has(`session/${to}_status`)).toBe(true)
	expect(source.rows.get(`session/${to}`)).toEqual(migrated)
})

it.each(['default', 'status'] as const)('deletes only the selected %s retry namespace', async scope => {
	const receiver = authState()
	const repo = makeLibSignalRepository(receiver.auth, P({ level: 'silent' }))
	const pn = '200000000002:2@s.whatsapp.net',
		lid = '300000000003:2@lid'
	await repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
	const address = repo.jidToSignalProtocolAddress(lid)
	receiver.rows.set(`session/${address}`, Buffer.from('authored chat ratchet'))
	receiver.rows.set(`session/${address}_status`, Buffer.from('authored status ratchet'))

	// The PN resolves to the LID row, as it does for encryption and decryption.
	await repo.deleteSession([pn], scope)
	expect(receiver.rows.has(`session/${address}`)).toBe(scope === 'status')
	expect(receiver.rows.has(`session/${address}_status`)).toBe(scope === 'default')
})

it('rejects an unknown session deletion scope without changing retained state', async () => {
	const receiver = authState()
	const repo = makeLibSignalRepository(receiver.auth, P({ level: 'silent' }))
	const pn = '200000000002:2@s.whatsapp.net'
	receiver.rows.set(`session/${repo.jidToSignalProtocolAddress(pn)}`, Buffer.from('authored chat ratchet'))
	const before = new Map(receiver.rows)
	await expect(repo.deleteSession([pn], 'future' as 'status')).rejects.toThrow('Unsupported session deletion scope')
	expect(receiver.rows).toEqual(before)
})

it('migrates a received status without requiring a saved device list', async () => {
	const receiver = authState(),
		sender = authState()
	const repo = makeLibSignalRepository(receiver.auth, P({ level: 'silent' }))
	const peer = makeLibSignalRepository(sender.auth, P({ level: 'silent' }))
	const pn = '200000000002:2@s.whatsapp.net',
		lid = '300000000003:2@lid',
		own = '100000000001:1@lid'
	const creds = receiver.auth.creds
	await peer.injectE2ESession({
		jid: own,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})
	const encrypted = await peer.encryptMessage({ jid: own, data: Buffer.from('authored received status') })
	const plaintext = await repo.decryptMessage({ jid: pn, ...encrypted, sessionScope: 'status' })
	expect(Buffer.from(plaintext).toString()).toBe('authored received status')
	expect(receiver.rows.has('device-list/200000000002')).toBe(false)
	await repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
	expect(receiver.rows.has(`session/${repo.jidToSignalProtocolAddress(pn)}_status`)).toBe(false)
	expect(receiver.rows.has(`session/${repo.jidToSignalProtocolAddress(lid)}_status`)).toBe(true)
	expect(receiver.rows.has('device-list/200000000002')).toBe(false)
})

it.each([false, true])('migrates normal and hosted devices in the same batch, hosted entry=%s', async hostedEntry => {
	const source = authState(),
		remote = authState()
	const repo = makeLibSignalRepository(source.auth, P({ level: 'silent' }))
	const creds = remote.auth.creds
	for (const jid of ['200000000002:2@s.whatsapp.net', '200000000002:99@hosted']) {
		await repo.injectE2ESession({
			jid,
			session: {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				}
			}
		})
		const address = repo.jidToSignalProtocolAddress(jid)
		source.rows.set(`session/${address}_status`, source.rows.get(`session/${address}`))
	}

	source.rows.set('device-list/200000000002', ['2', '99'])
	expect(
		await repo.migrateSession(
			hostedEntry ? '200000000002:99@hosted' : '200000000002:2@s.whatsapp.net',
			hostedEntry ? '300000000003:99@hosted.lid' : '300000000003:2@lid'
		)
	).toEqual({
		migrated: 2,
		skipped: 0,
		total: 2
	})
	for (const jid of ['300000000003:2@lid', '300000000003:99@hosted.lid']) {
		const address = repo.jidToSignalProtocolAddress(jid)
		expect(source.rows.has(`session/${address}`)).toBe(true)
		expect(source.rows.has(`session/${address}_status`)).toBe(true)
	}
})

it('clears both ratchets in the same commit when a status prekey replaces the identity', async () => {
	const receiver = authState()
	const sender = authState()
	const logger = P({ level: 'silent' })
	const repo = makeLibSignalRepository(receiver.auth, logger)
	const peer = makeLibSignalRepository(sender.auth, logger)
	const receiverJid = '100000000001:1@lid'
	const senderJid = '200000000002:2@lid'
	const creds = receiver.auth.creds
	await peer.injectE2ESession({
		jid: receiverJid,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})
	const plaintext = Buffer.from('authored replacement status')
	const encrypted = await peer.encryptMessage({ jid: receiverJid, data: plaintext })
	const address = repo.jidToSignalProtocolAddress(senderJid)
	receiver.rows.set(`identity-key/${address}`, generateSignalPubKey(initAuthCreds().signedIdentityKey.public))
	receiver.rows.set(`session/${address}`, Buffer.from('authored chat state'))
	const before = new Map(receiver.rows)

	receiver.rejectWrites(true)
	await expect(repo.decryptMessage({ jid: senderJid, ...encrypted, sessionScope: 'status' })).rejects.toThrow(
		'authored storage rejection'
	)
	expect(receiver.rows).toEqual(before)

	receiver.rejectWrites(false)
	expect(Buffer.from(await repo.decryptMessage({ jid: senderJid, ...encrypted, sessionScope: 'status' }))).toEqual(
		plaintext
	)
	expect(receiver.rows.has(`session/${address}`)).toBe(false)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(true)
	expect(receiver.rows.get(`identity-key/${address}`)).toEqual(
		generateSignalPubKey(sender.auth.creds.signedIdentityKey.public)
	)
})

it('advances an archived handshake for a delayed status without promoting it for subsequent chats', async () => {
	const { receiver, receiveRepo, senderJid, address, send, establish, preKey, sendRepo, receiverJid } =
		await chatSessionOnOneTimePreKey()
	const delayed = await send('delayed status')
	const header = proto.PreKeySignalMessage.decode(delayed.ciphertext.subarray(1))
	const base = Buffer.from(header.baseKey!).toString('base64')
	for (const keyId of [2, 3]) {
		receiver.rows.set(`pre-key/${keyId}`, preKey)
		await establish(keyId)
		await receiveRepo.decryptMessage({ jid: senderJid, ...(await send('new current chat')) })
	}

	const snapshot = () => {
		const row = receiver.rows.get(`session/${address}`)
		if (!isLegacySessionRecord(row) || !row._sessions) throw new Error('expected chat sessions')
		const { [base]: archived, ...siblings } = structuredClone(row._sessions)
		return { archived, siblings }
	}

	const original = snapshot()
	expect(original.archived?.indexInfo?.closed).toBeGreaterThanOrEqual(0)
	expect(Object.keys(original.siblings)).toHaveLength(2)
	expect(Object.values(original.siblings).filter(entry => entry?.indexInfo?.closed === -1)).toHaveLength(1)
	const open = () => receiveRepo.decryptMessage({ jid: senderJid, ...delayed, sessionScope: 'status' })
	const before = JSON.stringify(receiver.rows.get(`session/${address}`))
	receiver.rejectWrites(true)
	await expect(open()).rejects.toThrow()
	expect(JSON.stringify(receiver.rows.get(`session/${address}`))).toEqual(before)
	receiver.rejectWrites(false)
	expect(Buffer.from(await open()).toString()).toBe('delayed status')
	const updated = snapshot()
	expect(updated.siblings).toStrictEqual(original.siblings)
	expect(updated.archived).not.toEqual(original.archived)
	expect(updated.archived?.indexInfo?.closed).toBe(original.archived?.indexInfo?.closed)
	await expect(open()).rejects.toThrow()
	const reply = await receiveRepo.encryptMessage({ jid: senderJid, data: Buffer.from('reply') })
	expect(Buffer.from(await sendRepo.decryptMessage({ jid: receiverJid, ...reply })).toString()).toBe('reply')
	expect(Buffer.from(await receiveRepo.decryptMessage({ jid: senderJid, ...(await send('next DM')) })).toString()).toBe(
		'next DM'
	)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)
})

it('leaves the session unchanged when a delayed status no longer matches the trusted identity', async () => {
	const { receiver, receiveRepo, senderJid, address, send, establish, preKey } = await chatSessionOnOneTimePreKey()
	const delayed = await send('delayed status')
	receiver.rows.set('pre-key/2', preKey)
	await establish(2)
	await receiveRepo.decryptMessage({ jid: senderJid, ...(await send('current chat')) })
	const identity = generateSignalPubKey(Curve.generateKeyPair().public)
	receiver.rows.set(`identity-key/${address}`, identity)
	const before = JSON.stringify(receiver.rows.get(`session/${address}`))
	await expect(receiveRepo.decryptMessage({ jid: senderJid, ...delayed, sessionScope: 'status' })).rejects.toThrow()
	expect(JSON.stringify(receiver.rows.get(`session/${address}`))).toEqual(before)
	expect(receiver.rows.get(`identity-key/${address}`)).toEqual(identity)
	expect(receiver.rows.has(`session/${address}_status`)).toBe(false)
})
