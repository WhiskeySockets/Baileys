import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalDataTypeMap, SignalKeyStore, UserFacingSocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode, jidEncode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames = 0
	connects = 0
	sent: BinaryNode[] = []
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
		this.frames = 0
		this.connects++
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	drop() {
		this.open = false
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (++this.frames === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		} else if (this.frames === 2) {
			queueMicrotask(() => this.emit('CB:success', { tag: 'success', attrs: {} }))
		} else if (this.frames > 2) {
			void decodeBinaryNode(Buffer.from(data as Uint8Array)).then(node => this.sent.push(node))
		}

		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

const { default: makeWASocket } = await import('../../Socket')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { generateSignalPubKey } = await import('../../Utils/crypto')
const { encodeWAMessage } = await import('../../Utils/generics')
const { generatePreKey } = await import('libsignal')

const ME_PN = '15550000001:1@s.whatsapp.net'
const ME_LID = '9990001:1@lid'
const PEER_PN_USER = '15550000002'
const PEER_PN = `${PEER_PN_USER}@s.whatsapp.net`
const PEER_LID_USER = '9990002'
const PEER_LID = `${PEER_LID_USER}@lid`
const PEER_LID_2 = '9990099@lid'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (isDone: () => boolean) => {
	const giveUpAt = Date.now() + 4_000
	while (!isDone()) {
		if (Date.now() > giveUpAt) throw new Error('waited too long')
		await sleep(2)
	}
}

const silentLogger = () => {
	const logger = P({ level: 'silent' })
	logger.child = () => logger as never
	return logger
}

const makeSharedBacking = () => {
	const data = new Map<string, Map<string, unknown>>()
	const rawKeys: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const bucket = data.get(type)
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = bucket?.get(id)
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async (updates: SignalDataSet) => {
			for (const type of Object.keys(updates) as (keyof SignalDataTypeMap)[]) {
				let bucket = data.get(type)
				if (!bucket) {
					bucket = new Map()
					data.set(type, bucket)
				}

				const entries = updates[type]
				if (!entries) continue
				for (const [id, value] of Object.entries(entries)) {
					if (value === null || value === undefined) bucket.delete(id)
					else bucket.set(id, value)
				}
			}
		}
	}
	return { data, rawKeys }
}

const makeBundleFor = (creds: ReturnType<typeof initAuthCreds>, preKeyId: number) => {
	const pk = generatePreKey(preKeyId)
	return {
		bundle: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			},
			preKey: { keyId: pk.keyId, publicKey: generateSignalPubKey(pk.keyPair.public) }
		},
		preKey: pk
	}
}

/** Creates a peer account + repository that can establish a real Signal session and encrypt stanzas for `receiver`. */
const makePeer = async (
	receiverCreds: ReturnType<typeof initAuthCreds>,
	receiverKeys: SignalKeyStore,
	peerPnJid: string,
	peerLidJid: string,
	preKeyId: number
) => {
	const peerCreds = initAuthCreds()
	peerCreds.me = { id: peerPnJid, lid: peerLidJid, name: 'Peer' }
	const { rawKeys } = makeSharedBacking()
	const logger = silentLogger()
	const peerRepo = makeLibSignalRepository(
		{
			creds: peerCreds,
			keys: addTransactionCapability(rawKeys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		},
		logger
	)
	const { bundle, preKey } = makeBundleFor(receiverCreds, preKeyId)
	await receiverKeys.set({ 'pre-key': { [String(preKey.keyId)]: preKey.keyPair } })
	await peerRepo.injectE2ESession({ jid: ME_LID, session: bundle })
	const encryptStanza = async (id: string, text: string, attrs: Record<string, string>) => {
		const { type, ciphertext } = await peerRepo.encryptMessage({
			jid: ME_LID,
			data: encodeWAMessage({ conversation: text })
		})
		const node: BinaryNode = {
			tag: 'message',
			attrs: { id, type: 'text', t: '1700000000', ...attrs },
			content: [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
		}
		return Object.assign(node, { encType: type })
	}

	return { peerCreds, peerRepo, encryptStanza }
}

/**
 * Establishes a Signal session between `peer` and `receiver` stored under `pnJid` (without triggering USync),
 * and exchanges one reply so `peer` clears its pending pre-key and sends plain Whisper (`msg`) stanzas afterwards.
 */
const seedEstablishedPnSession = async (
	receiverCreds: ReturnType<typeof initAuthCreds>,
	receiverKeys: SignalKeyStore,
	peer: Awaited<ReturnType<typeof makePeer>>,
	pnJid: string,
	pnSessionId: string,
	preKeyId: number
) => {
	const seedLogger = silentLogger()
	const tempBacking = makeSharedBacking()
	const tempKeys = addTransactionCapability(tempBacking.rawKeys, seedLogger, {
		maxCommitRetries: 1,
		delayBetweenTriesMs: 1
	})
	await tempKeys.set({ 'pre-key': await receiverKeys.get('pre-key', [String(preKeyId)]) })
	const tempRepo = makeLibSignalRepository({ creds: receiverCreds, keys: tempKeys }, seedLogger)
	const seedMsg = await peer.peerRepo.encryptMessage({
		jid: ME_LID,
		data: encodeWAMessage({ conversation: 'seed' })
	})
	await tempRepo.decryptMessage({ jid: pnJid, type: seedMsg.type, ciphertext: seedMsg.ciphertext })
	const reply = await tempRepo.encryptMessage({
		jid: pnJid,
		data: encodeWAMessage({ conversation: 'seed-reply' })
	})
	await peer.peerRepo.decryptMessage({ jid: ME_LID, type: reply.type, ciphertext: reply.ciphertext })
	const pnSession = (await tempKeys.get('session', [pnSessionId]))[pnSessionId]!
	const pnId = (await tempKeys.get('identity-key', [pnSessionId]))[pnSessionId]!
	expect(pnSession).toBeDefined()
	return { pnSession, pnId }
}

const setup = async (
	opts: {
		shared?: ReturnType<typeof makeSharedBacking>
		creds?: ReturnType<typeof initAuthCreds>
		config?: Partial<UserFacingSocketConfig>
	} = {}
) => {
	const shared = opts.shared ?? makeSharedBacking()
	const creds = opts.creds ?? initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const logger = silentLogger()
	const keys = addTransactionCapability(shared.rawKeys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

	let migrateCalls = 0
	let storeMappingCalls = 0
	let failNextMigrate: Error | undefined
	let pauseMigrate: (() => void) | undefined
	let pauseRelease: (() => void) | undefined
	let migrateStarted: (() => void) | undefined

	const sock = makeWASocket({
		auth: { creds, keys },
		logger,
		autoConnect: false,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		retryRequestDelayMs: 0,
		reconnect: () => 0,
		...opts.config
	})
	const ws = sock.ws as unknown as FakeSocketClient

	const origMigrate = sock.signalRepository.migrateSession.bind(sock.signalRepository)
	sock.signalRepository.migrateSession = async (fromJid: string, toJid: string) => {
		migrateCalls++
		migrateStarted?.()
		migrateStarted = undefined
		if (pauseMigrate) {
			const release = pauseMigrate
			pauseMigrate = undefined
			await new Promise<void>(resolve => {
				pauseRelease = () => {
					release()
					resolve()
				}
			})
		}

		if (failNextMigrate) {
			const err = failNextMigrate
			failNextMigrate = undefined
			throw err
		}

		return origMigrate(fromJid, toJid)
	}

	const origStore = sock.signalRepository.lidMapping.storeLIDPNMappings.bind(sock.signalRepository.lidMapping)
	sock.signalRepository.lidMapping.storeLIDPNMappings = async (...args) => {
		storeMappingCalls++
		return origStore(...args)
	}

	const received: { id: string; text?: string; stub?: number }[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => {
		if (type !== 'notify') return
		for (const msg of messages) {
			received.push({
				id: msg.key.id!,
				text: msg.message?.conversation ?? undefined,
				stub: msg.messageStubType ?? undefined
			})
		}
	})

	await sock.connect()
	await until(() => ws.frames >= 2)
	await sleep(5)
	sock.ev.flush()

	const deliver = async (node: BinaryNode) => {
		const before = received.length
		ws.emit('CB:message', node)
		await until(() => received.length > before)
		return received[received.length - 1]!
	}

	return {
		sock,
		ws,
		creds,
		keys,
		shared,
		received,
		deliver,
		counts: () => ({ migrateCalls, storeMappingCalls }),
		resetCounts: () => {
			migrateCalls = 0
			storeMappingCalls = 0
		},
		setFailNextMigrate: (err: Error) => {
			failNextMigrate = err
		},
		pauseNextMigrate: () => {
			const started = new Promise<void>(resolve => {
				migrateStarted = resolve
			})
			pauseMigrate = () => {}

			return { started, release: () => pauseRelease?.() }
		},
		teardown: () => sock.destroy()
	}
}

const GROUP = '120363000000000001@g.us'
const LID_ROW = `${PEER_LID_USER}_1.0`
const PN_ROW = `${PEER_PN_USER}.0`

/** A group message with the sender key in a pairwise part. `isPairwiseReadable: false` changes the last byte of that part. */
const groupStanza = async (
	{ peerRepo }: Awaited<ReturnType<typeof makePeer>>,
	id: string,
	text: string,
	isPairwiseReadable = true
): Promise<BinaryNode> => {
	const { ciphertext, senderKeyDistributionMessage } = await peerRepo.encryptGroupMessage({
		group: GROUP,
		meId: PEER_LID,
		data: encodeWAMessage({ conversation: text })
	})
	const pairwise = await peerRepo.encryptMessage({
		jid: ME_LID,
		data: encodeWAMessage({
			senderKeyDistributionMessage: {
				groupId: GROUP,
				axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
			}
		})
	})
	const content = Buffer.from(pairwise.ciphertext)
	if (!isPairwiseReadable) content[content.length - 1]! ^= 0xff
	return {
		tag: 'message',
		attrs: {
			id,
			type: 'text',
			t: '1700000000',
			from: GROUP,
			participant: PEER_LID,
			participant_pn: PEER_PN,
			addressing_mode: 'lid'
		},
		content: [
			{ tag: 'enc', attrs: { v: '2', type: pairwise.type }, content },
			{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }
		]
	}
}

/** Puts the session of device 0 back under the phone number, as another writer of the same store can. */
const saveUnderPhoneNumber = async (shared: ReturnType<typeof makeSharedBacking>) => {
	const { [LID_ROW]: session } = await shared.rawKeys.get('session', [LID_ROW])
	const { [LID_ROW]: identity } = await shared.rawKeys.get('identity-key', [LID_ROW])
	expect(session).toBeDefined()
	await shared.rawKeys.set({
		session: { [LID_ROW]: null, [PN_ROW]: session! },
		'identity-key': { [LID_ROW]: null, [PN_ROW]: identity! }
	})
}

describe('messages-recv per-device sender migration cache', () => {
	it('runs migrateSession once per sender device when alt is a LID (device 0)', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 10)
			const attrs = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }

			const m1 = await ctx.deliver(await peer.encryptStanza('lid-alt-1', 'first', attrs))
			expect(m1.text).toBe('first')
			expect(ctx.counts()).toEqual({ migrateCalls: 1, storeMappingCalls: 1 })

			// Repeated messages with alt=LID must not re-run migrateSession even though getPNForLID returns `:0`.
			for (let i = 2; i <= 5; i++) {
				const m = await ctx.deliver(await peer.encryptStanza(`lid-alt-${i}`, `msg-${i}`, attrs))
				expect(m.text).toBe(`msg-${i}`)
			}

			expect(ctx.counts()).toEqual({ migrateCalls: 1, storeMappingCalls: 1 })
		} finally {
			await ctx.teardown()
		}
	})

	it('runs migrateSession once per sender device when alt is a PN from a companion device', async () => {
		const ctx = await setup()
		try {
			const peerLid42 = `${PEER_LID_USER}:42@lid`
			const peerPn42 = `${PEER_PN_USER}:42@s.whatsapp.net`
			const peer = await makePeer(ctx.creds, ctx.keys, peerPn42, peerLid42, 11)
			const attrs = { from: peerLid42, sender_pn: PEER_PN, addressing_mode: 'lid' }

			const m1 = await ctx.deliver(await peer.encryptStanza('pn-alt-1', 'hello-42', attrs))
			expect(m1.text).toBe('hello-42')
			expect(ctx.counts()).toEqual({ migrateCalls: 1, storeMappingCalls: 1 })

			for (let i = 2; i <= 5; i++) {
				const m = await ctx.deliver(await peer.encryptStanza(`pn-alt-${i}`, `msg-${i}`, attrs))
				expect(m.text).toBe(`msg-${i}`)
			}

			expect(ctx.counts()).toEqual({ migrateCalls: 1, storeMappingCalls: 1 })
		} finally {
			await ctx.teardown()
		}
	})

	it('migrates two devices of one sender independently and moves a PN session left on the second device', async () => {
		const ctx = await setup()
		try {
			// Device 0 sends first and establishes the known pair + cache entry for device 0.
			const dev0 = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 20)
			const attrs0 = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }
			expect((await ctx.deliver(await dev0.encryptStanza('d0-1', 'from-0', attrs0))).text).toBe('from-0')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Device 2 already has an established session stored under the PN (`PEER_PN_USER.2`) before sending.
			const dev2Pn = `${PEER_PN_USER}:2@s.whatsapp.net`
			const dev2Lid = `${PEER_LID_USER}:2@lid`
			const dev2 = await makePeer(ctx.creds, ctx.keys, dev2Pn, dev2Lid, 21)
			const { pnSession: pn2Session, pnId: pn2Id } = await seedEstablishedPnSession(
				ctx.creds,
				ctx.keys,
				dev2,
				dev2Pn,
				`${PEER_PN_USER}.2`,
				21
			)
			await ctx.keys.set({
				session: { [`${PEER_PN_USER}.2`]: pn2Session },
				'identity-key': { [`${PEER_PN_USER}.2`]: pn2Id }
			})
			// Ensure no LID session exists for device 2 yet.
			expect((await ctx.keys.get('session', [`${PEER_LID_USER}_1.2`]))[`${PEER_LID_USER}_1.2`]).toBeUndefined()

			// Now device 2 sends a regular Whisper `msg` addressed via LID:2 + sender_pn (no `:2` on sender_pn).
			// Device 0 being cached must NOT skip device 2's first migration; PN.2 must move to LID_1.2 and decrypt!
			const attrs2 = { from: dev2Lid, sender_pn: PEER_PN, addressing_mode: 'lid' }
			const dev2Stanza = await dev2.encryptStanza('d2-1', 'from-2', attrs2)
			expect(dev2Stanza.encType).toBe('msg')
			const m2 = await ctx.deliver(dev2Stanza)
			expect(m2.text).toBe('from-2')
			expect(ctx.counts().migrateCalls).toBe(2)

			// Subsequent messages from both device 0 and device 2 skip migration.
			expect((await ctx.deliver(await dev0.encryptStanza('d0-2', 'from-0-again', attrs0))).text).toBe('from-0-again')
			expect((await ctx.deliver(await dev2.encryptStanza('d2-2', 'from-2-again', attrs2))).text).toBe('from-2-again')
			expect(ctx.counts().migrateCalls).toBe(2)
		} finally {
			await ctx.teardown()
		}
	})

	it('still migrates once on the first message when the pair was learned by history sync beforehand', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 30)
			// Establish a session under PN.0 before the pair is known.
			const { pnSession, pnId } = await seedEstablishedPnSession(
				ctx.creds,
				ctx.keys,
				peer,
				PEER_PN,
				`${PEER_PN_USER}.0`,
				30
			)
			await ctx.keys.set({
				session: { [`${PEER_PN_USER}.0`]: pnSession },
				'identity-key': { [`${PEER_PN_USER}.0`]: pnId }
			})

			// History sync learns the pair without migrating sessions.
			await ctx.sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: PEER_LID, pn: PEER_PN }])
			ctx.resetCounts()

			// First incoming Whisper `msg` sees `known === true`, must still migrate PN.0 -> LID_1.0 and decrypt!
			const attrs = { from: PEER_LID, sender_pn: PEER_PN, addressing_mode: 'lid' }
			const stanza1 = await peer.encryptStanza('hs-1', 'after-sync-1', attrs)
			expect(stanza1.encType).toBe('msg')
			const m1 = await ctx.deliver(stanza1)
			expect(m1.text).toBe('after-sync-1')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Second message skips migration.
			const m2 = await ctx.deliver(await peer.encryptStanza('hs-2', 'after-sync-2', attrs))
			expect(m2.text).toBe('after-sync-2')
			expect(ctx.counts().migrateCalls).toBe(1)
		} finally {
			await ctx.teardown()
		}
	})

	it('forgets the cached sender when the pair changes to a new LID', async () => {
		const ctx = await setup()
		try {
			const peer1 = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 40)
			const attrs1 = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }
			expect((await ctx.deliver(await peer1.encryptStanza('pc-1', 'old-lid', attrs1))).text).toBe('old-lid')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Now the same PN announces a new LID.
			const peer2 = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID_2, 41)
			const attrs2 = { from: PEER_PN, sender_lid: PEER_LID_2, addressing_mode: 'pn' }
			expect((await ctx.deliver(await peer2.encryptStanza('pc-2', 'new-lid', attrs2))).text).toBe('new-lid')
			expect(ctx.counts().migrateCalls).toBe(2)

			// Repeated messages on the new LID are cached again.
			expect((await ctx.deliver(await peer2.encryptStanza('pc-3', 'new-lid-2', attrs2))).text).toBe('new-lid-2')
			expect(ctx.counts().migrateCalls).toBe(2)
		} finally {
			await ctx.teardown()
		}
	})

	it('does not remember a sender when a known move fails or is stopped', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 50)
			await ctx.sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: PEER_LID, pn: PEER_PN }])
			ctx.resetCounts()

			const attrs = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }
			ctx.setFailNextMigrate(new Error('transient store error'))
			// Known sender failure is swallowed by moveSender, so message still decrypts, but must NOT be cached.
			expect((await ctx.deliver(await peer.encryptStanza('fail-1', 'first', attrs))).text).toBe('first')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Next message retries migrateSession and succeeds, then caches it.
			expect((await ctx.deliver(await peer.encryptStanza('fail-2', 'second', attrs))).text).toBe('second')
			expect(ctx.counts().migrateCalls).toBe(2)

			expect((await ctx.deliver(await peer.encryptStanza('fail-3', 'third', attrs))).text).toBe('third')
			expect(ctx.counts().migrateCalls).toBe(2)

			// Stopped move: if the connection drops while migrateSession is paused, completing it later must not cache it.
			const c1 = ctx.ws.connects
			ctx.ws.drop()
			await until(() => ctx.ws.connects > c1 && ctx.ws.open && ctx.ws.frames >= 2)
			await sleep(5)
			const pause = ctx.pauseNextMigrate()
			const stoppedStanza = await peer.encryptStanza('stop-1', 'stopped', attrs)
			ctx.ws.emit('CB:message', stoppedStanza)
			await pause.started
			const c2 = ctx.ws.connects
			ctx.ws.drop()
			await until(() => ctx.ws.connects > c2 && ctx.ws.open && ctx.ws.frames >= 2)
			pause.release()
			await sleep(10)
			// Next message on the new connection must still run migrateSession.
			const beforeStopRetry = ctx.counts().migrateCalls
			expect((await ctx.deliver(await peer.encryptStanza('stop-2', 'after-stop', attrs))).text).toBe('after-stop')
			expect(ctx.counts().migrateCalls).toBe(beforeStopRetry + 1)
		} finally {
			await ctx.teardown()
		}
	})

	it('reads messages after a session is deleted, and moves again after one is saved under the phone number', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 60)
			const attrs = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }

			expect((await ctx.deliver(await peer.encryptStanza('del-1', 'm1', attrs))).text).toBe('m1')
			expect((await ctx.deliver(await peer.encryptStanza('del-2', 'm2', attrs))).text).toBe('m2')
			expect(ctx.counts().migrateCalls).toBe(1)

			// The sender starts a new session after ours was deleted.
			await ctx.sock.signalRepository.deleteSession([PEER_LID])
			const peerAfterDel = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 61)
			expect((await ctx.deliver(await peerAfterDel.encryptStanza('del-3', 'm3', attrs))).text).toBe('m3')
			ctx.resetCounts()

			// Saving a session directly under the PN must also forget the cached migration.
			const pn2 = jidEncode('15550000099', 's.whatsapp.net')
			const lid2 = jidEncode('9990098', 'lid')
			const peerB = await makePeer(ctx.creds, ctx.keys, pn2, lid2, 63)
			const attrsB = { from: pn2, sender_lid: lid2, addressing_mode: 'pn' }
			expect((await ctx.deliver(await peerB.encryptStanza('pn-save-1', 'b1', attrsB))).text).toBe('b1')
			expect(ctx.counts().migrateCalls).toBe(1)
			// Simulate saving a session directly under the PN address.
			const peerBundle = makeBundleFor(peerAfterDel.peerCreds, 62).bundle
			jest.spyOn(ctx.sock.signalRepository.lidMapping, 'getLIDForPN').mockResolvedValueOnce(null)
			await ctx.sock.signalRepository.injectE2ESession({ jid: pn2, session: peerBundle })
			expect((await ctx.keys.get('session', ['15550000099.0']))['15550000099.0']).toBeDefined()
			// Next message must see the invalidation and re-run migration.
			expect((await ctx.deliver(await peerB.encryptStanza('pn-save-2', 'b2', attrsB))).text).toBe('b2')
			expect(ctx.counts().migrateCalls).toBe(2)
		} finally {
			await ctx.teardown()
		}
	})

	it('clears the cache on reconnect so the first message on the new connection runs migration once', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 70)
			const attrs = { from: PEER_PN, sender_lid: PEER_LID, addressing_mode: 'pn' }

			expect((await ctx.deliver(await peer.encryptStanza('rc-1', 'before-drop', attrs))).text).toBe('before-drop')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Drop and reconnect the websocket.
			const beforeConnects = ctx.ws.connects
			ctx.ws.drop()
			await until(() => ctx.ws.connects > beforeConnects && ctx.ws.open && ctx.ws.frames >= 2)
			await sleep(5)

			expect((await ctx.deliver(await peer.encryptStanza('rc-2', 'after-drop-1', attrs))).text).toBe('after-drop-1')
			expect(ctx.counts().migrateCalls).toBe(2)

			expect((await ctx.deliver(await peer.encryptStanza('rc-3', 'after-drop-2', attrs))).text).toBe('after-drop-2')
			expect(ctx.counts().migrateCalls).toBe(2)
		} finally {
			await ctx.teardown()
		}
	})

	it('recovers when a second process sharing the store saves a session under the phone number', async () => {
		const shared = makeSharedBacking()
		const ctx = await setup({ shared })
		try {
			const peer1 = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 80)
			const attrs = { from: PEER_LID, sender_pn: PEER_PN, addressing_mode: 'lid' }

			// Process 1 receives message 1 and caches `PEER_PN_USER:0 -> PEER_LID_USER`.
			expect((await ctx.deliver(await peer1.encryptStanza('sp-1', 'initial', attrs))).text).toBe('initial')
			expect(ctx.counts().migrateCalls).toBe(1)

			// Process 2 (separate repo on the same shared backing store) deletes the LID session and saves
			// a brand-new established session under the phone number (`PEER_PN_USER.0`), invisible to Process 1's memory.
			const peer2 = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 81)
			const { pnSession: newPnSession, pnId: newPnId } = await seedEstablishedPnSession(
				ctx.creds,
				ctx.keys,
				peer2,
				PEER_PN,
				`${PEER_PN_USER}.0`,
				81
			)

			// Write directly to the shared backing store (simulating another process).
			await shared.rawKeys.set({
				session: { [`${PEER_LID_USER}_1.0`]: null, [`${PEER_PN_USER}.0`]: newPnSession },
				'identity-key': { [`${PEER_LID_USER}_1.0`]: null, [`${PEER_PN_USER}.0`]: newPnId }
			})

			// Next regular Whisper `msg` from peer2 arrives at Process 1: Process 1 skips migration initially,
			// sees decrypt fail (no LID session), forgets cache, runs migration (moving PN.0 -> LID_1.0), and decrypts!
			const stanza2 = await peer2.encryptStanza('sp-2', 'from-proc2', attrs)
			expect(stanza2.encType).toBe('msg')
			const recovered = await ctx.deliver(stanza2)
			expect(recovered.text).toBe('from-proc2')
			expect(recovered.stub).toBeUndefined()
			expect(ctx.counts().migrateCalls).toBe(2)
		} finally {
			await ctx.teardown()
		}
	})

	it.each([
		['its session is under the phone number again', true],
		['a session of another device moves', false]
	])('delivers a group message and asks for its pairwise part again when %s', async (_, isSavedAgain) => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 90)
			expect((await ctx.deliver(await groupStanza(peer, 'group-1', 'one'))).text).toBe('one')

			if (isSavedAgain) {
				await saveUnderPhoneNumber(ctx.shared)
			} else {
				const { [LID_ROW]: session } = await ctx.keys.get('session', [LID_ROW])
				await ctx.shared.rawKeys.set({
					session: { [`${PEER_PN_USER}.5`]: session! },
					'device-list': { [PEER_PN_USER]: ['0', '5'] }
				})
			}

			const answers = () => ctx.ws.sent.filter(({ attrs }) => attrs.id === 'group-2')
			expect((await ctx.deliver(await groupStanza(peer, 'group-2', 'two', isSavedAgain))).text).toBe('two')
			await until(() => answers().length > 0)
			expect(answers().map(({ tag, attrs }) => [tag, attrs.type])).toEqual([['receipt', 'retry']])
		} finally {
			await ctx.teardown()
		}
	})

	it('reads two messages of one sender in different chats when both wait for the same move', async () => {
		const ctx = await setup()
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 95)
			const attrs = { from: PEER_LID, sender_pn: PEER_PN, addressing_mode: 'lid' }
			const groupAttrs = { from: GROUP, participant: PEER_LID, participant_pn: PEER_PN, addressing_mode: 'lid' }
			expect((await ctx.deliver(await peer.encryptStanza('both-1', 'one', attrs))).text).toBe('one')
			await saveUnderPhoneNumber(ctx.shared)

			const move = ctx.pauseNextMigrate()
			const two = await peer.encryptStanza('both-2', 'two', attrs)
			const three = await peer.encryptStanza('both-3', 'three', groupAttrs)
			ctx.ws.emit('CB:message', two)
			ctx.ws.emit('CB:message', three)
			await move.started
			// the other message fails to decrypt too, and waits for this move
			await sleep(50)
			expect(ctx.received).toHaveLength(1)
			move.release()
			await until(() => ctx.received.length === 3)
			expect(ctx.received.map(({ text }) => text).sort()).toEqual(['one', 'three', 'two'])
			expect(ctx.received.every(({ stub }) => stub === undefined)).toBe(true)
		} finally {
			await ctx.teardown()
		}
	})

	it('finds a session left under the phone number after the LID session is deleted', async () => {
		const ctx = await setup()
		try {
			const older = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 100)
			const { pnSession, pnId } = await seedEstablishedPnSession(ctx.creds, ctx.keys, older, PEER_PN, PN_ROW, 100)
			const newer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 101)
			const attrs = { from: PEER_LID, sender_pn: PEER_PN, addressing_mode: 'lid' }
			expect((await ctx.deliver(await newer.encryptStanza('left-1', 'one', attrs))).text).toBe('one')

			await ctx.shared.rawKeys.set({ session: { [PN_ROW]: pnSession }, 'identity-key': { [PN_ROW]: pnId } })
			expect((await ctx.deliver(await newer.encryptStanza('left-2', 'two', attrs))).text).toBe('two')
			await ctx.sock.signalRepository.deleteSession([PEER_LID])
			expect((await ctx.deliver(await older.encryptStanza('left-3', 'three', attrs))).text).toBe('three')
		} finally {
			await ctx.teardown()
		}
	})

	it('does not call migrateSession of an own repository for a known pair of device 0', async () => {
		const ctx = await setup({
			config: { makeSignalRepository: (...args) => ({ ...makeLibSignalRepository(...args) }) }
		})
		try {
			const peer = await makePeer(ctx.creds, ctx.keys, PEER_PN, PEER_LID, 110)
			const attrs = { from: PEER_LID, sender_pn: PEER_PN, addressing_mode: 'lid' }
			expect((await ctx.deliver(await peer.encryptStanza('own-1', 'one', attrs))).text).toBe('one')
			ctx.resetCounts()
			for (const id of ['own-2', 'own-3']) {
				expect((await ctx.deliver(await peer.encryptStanza(id, id, attrs))).text).toBe(id)
			}

			expect(ctx.counts().migrateCalls).toBe(0)
		} finally {
			await ctx.teardown()
		}
	})
})
