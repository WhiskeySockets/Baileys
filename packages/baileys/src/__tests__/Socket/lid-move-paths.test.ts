/**
 * Every way Baileys learns the LID of a phone number, with a session under the number. The session has to move
 * with the pair: once that is saved, it is only looked for at the LID.
 */
import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { deflateSync } from 'zlib'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, SignalDataSet, SignalKeyStore } from '../../Types'
import { WAMessageAddressingMode } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	onSend?: (frame: Uint8Array) => void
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
		this.onSend?.(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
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
const { unpadRandomMax16, writeRandomPadMax16 } = await import('../../Utils/generics')
const { default: processMessage } = await import('../../Utils/process-message')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PN = '5511888888888@s.whatsapp.net'
const LID = '222222222222222@lid'
const PN_ROW = '5511888888888.0'
const LID_ROW = '222222222222222_1.0'
const GROUP = '120363000000000001@g.us'

/** Others that the server knows, and we have never talked to. */
const OTHERS = Array.from({ length: 50 }, (_, i) => ({
	pn: `55117000000${10 + i}@s.whatsapp.net`,
	lid: `3333333333333${10 + i}@lid`
}))
const LIDS = new Map([
	[PN, LID],
	['5511999999999@s.whatsapp.net', '123456789012345@lid'],
	...OTHERS.map(({ pn, lid }) => [pn, lid] as const)
])

const logger = P({ level: 'silent' })

const makeMemoryKeys = () => {
	const rows = new Map<string, any>()
	const reads: string[] = []
	let fails: (data: SignalDataSet) => boolean = () => false
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			reads.push(type)
			return Object.fromEntries(
				ids.flatMap(id => (rows.has(`${type}/${id}`) ? [[id, rows.get(`${type}/${id}`)]] : []))
			) as any
		},
		set: async (data: SignalDataSet) => {
			if (fails(data)) throw new Error('cannot save')
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
	return { keys, rows, reads, failSaves: (when: typeof fails) => void (fails = when) }
}

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode | undefined> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
	}
}

/** Our socket and a contact who have talked under the contact's number. The server only tells the LID once `lidKnown`. */
const makePair = async () => {
	const { keys, rows, reads, failSaves } = makeMemoryKeys()
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	creds.account = {
		details: Buffer.alloc(1),
		accountSignature: Buffer.alloc(64),
		accountSignatureKey: Buffer.alloc(32),
		deviceSignature: Buffer.alloc(64)
	}
	const server = { lidKnown: false }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
		cachedGroupMetadata: async () => group,
		auth: { creds, keys }
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const sent: BinaryNode[] = []
	const answer = (node: BinaryNode) => {
		sent.push(node)
		const { id } = node.attrs
		if (node.tag !== 'iq' || !id) return
		const usync = getBinaryNodeChild(node, 'usync')
		const users = usync ? getBinaryNodeChildren(getBinaryNodeChild(usync, 'list'), 'user') : []
		const wantsKeys = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
		const list: BinaryNode = {
			tag: 'list',
			attrs: {},
			content: wantsKeys.length
				? wantsKeys.map(({ attrs }) => keyBundle(attrs.jid!))
				: users.map(
						({ attrs }): BinaryNode => ({
							tag: 'user',
							attrs: { jid: attrs.jid! },
							content: [
								{
									tag: 'devices',
									attrs: {},
									content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }]
								},
								...(server.lidKnown && LIDS.has(attrs.jid!)
									? [{ tag: 'lid', attrs: { val: LIDS.get(attrs.jid!)! } }]
									: [])
							]
						})
					)
		}
		const reply: BinaryNode = {
			tag: 'iq',
			attrs: { id, type: 'result', from: 's.whatsapp.net' },
			content: [usync ? { tag: 'usync', attrs: {}, content: [list] } : list]
		}
		setImmediate(() => ws.emit(`TAG:${id}`, reply))
	}

	ws.onSend = frame => void decodeSentFrame(frame).then(node => node && answer(node))

	const contactCreds = initAuthCreds()
	const contactKeys = addTransactionCapability(makeMemoryKeys().keys, logger, {
		maxCommitRetries: 1,
		delayBetweenTriesMs: 1
	})
	const contact = makeLibSignalRepository({ creds: contactCreds, keys: contactKeys }, logger)
	const preKey = Curve.generateKeyPair()
	await contactKeys.set({ 'pre-key': { 1: preKey } })
	const { registrationId, signedIdentityKey, signedPreKey } = contactCreds
	const key = (tag: string, keyId: number, value: Uint8Array, signature: Uint8Array): BinaryNode => ({
		tag,
		attrs: {},
		content: [
			{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, keyId]) },
			{ tag: 'value', attrs: {}, content: value },
			{ tag: 'signature', attrs: {}, content: signature }
		]
	})
	/** What the server gives for any device: the keys of the contact. */
	function keyBundle(jid: string): BinaryNode {
		const registration = Buffer.alloc(4)
		registration.writeUInt32BE(registrationId)
		return {
			tag: 'user',
			attrs: { jid },
			content: [
				{ tag: 'registration', attrs: {}, content: registration },
				{ tag: 'identity', attrs: {}, content: signedIdentityKey.public },
				key('skey', signedPreKey.keyId, signedPreKey.keyPair.public, signedPreKey.signature),
				key('key', 1, preKey.public, signedPreKey.signature)
			]
		}
	}

	const ours = sock.signalRepository
	await ours.injectE2ESession({
		jid: PN,
		session: {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
	})
	const first = await ours.encryptMessage({ jid: PN, data: Buffer.from('hello') })
	await contact.decryptMessage({ jid: ME_LID, ...first })
	const late = await contact.encryptMessage({ jid: ME_LID, data: Buffer.from('on its way') })
	expect(rows.has(`session/${PN_ROW}`)).toBe(true)
	expect(rows.has(`session/${LID_ROW}`)).toBe(false)
	server.lidKnown = true

	/** Opens the message that the contact sent on the first session. */
	const openLate = async () => Buffer.from(await ours.decryptMessage({ jid: LID, ...late })).toString()

	const expectContactReadsUs = async () => {
		for (const jid of [PN, LID]) {
			const sent = await ours.encryptMessage({ jid, data: Buffer.from(jid) })
			expect(sent.type).toBe('msg')
			expect(Buffer.from(await contact.decryptMessage({ jid: ME_LID, ...sent })).toString()).toBe(jid)
		}
	}

	const expectMoved = async () => {
		expect(rows.get('lid-mapping/5511888888888')).toBe('222222222222222')
		expect(rows.has(`session/${PN_ROW}`)).toBe(false)
		expect(await openLate()).toBe('on its way')
		await expectContactReadsUs()
	}

	/** A message of the contact, as the server delivers it. */
	const messageFrom = async (from: string, text: string): Promise<BinaryNode> => {
		const data = writeRandomPadMax16(proto.Message.encode({ conversation: text }).finish())
		const { type, ciphertext } = await contact.encryptMessage({ jid: ME_LID, data })
		const alt: BinaryNode['attrs'] = from === PN ? { sender_lid: LID } : { sender_pn: PN }
		return {
			tag: 'message',
			attrs: { id: text, from, type: 'text', t: String(Math.floor(Date.now() / 1000)), ...alt },
			content: [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
		}
	}

	/** The contact lost its session with us, and starts one with new keys of ours. */
	const startNewSession = async () => {
		const ourPreKey = Curve.generateKeyPair()
		await sock.authState.keys.set({ 'pre-key': { 9001: ourPreKey } })
		await contact.deleteSession([ME_LID])
		await contact.injectE2ESession({
			jid: ME_LID,
			session: {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				preKey: { keyId: 9001, publicKey: generateSignalPubKey(ourPreKey.public) },
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				}
			}
		})
	}

	const readByContact = async (enc: BinaryNode) => {
		const ciphertext = enc.content as Uint8Array
		const data = await contact.decryptMessage({ jid: ME_LID, type: enc.attrs.type as 'msg' | 'pkmsg', ciphertext })
		return proto.Message.decode(unpadRandomMax16(data)).conversation
	}

	return {
		sock,
		ws,
		creds,
		rows,
		reads,
		sent,
		server,
		failSaves,
		openLate,
		expectContactReadsUs,
		expectMoved,
		messageFrom,
		startNewSession,
		readByContact
	}
}

type Pair = Awaited<ReturnType<typeof makePair>>

const group: GroupMetadata = {
	id: GROUP,
	owner: undefined,
	subject: 'group',
	addressingMode: WAMessageAddressingMode.PN,
	participants: [ME_PN.replace(':4', ''), PN, ...OTHERS.map(({ pn }) => pn)].map(id => ({ id, admin: null }))
}

const receiveHistory = async ({ sock, creds }: Pair, pairs: Array<{ pn: string; lid: string }>) => {
	const history = proto.HistorySync.encode({
		syncType: proto.HistorySync.HistorySyncType.RECENT,
		phoneNumberToLidMappings: pairs.map(({ pn, lid }) => ({ pnJid: pn, lidJid: lid }))
	}).finish()
	await processMessage(
		{
			key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: true, id: 'history' },
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
					historySyncNotification: {
						syncType: proto.Message.HistorySyncType.RECENT,
						initialHistBootstrapInlinePayload: deflateSync(history)
					}
				}
			}
		},
		{
			shouldProcessHistoryMsg: true,
			ev: sock.ev,
			creds,
			keyStore: sock.authState.keys as any,
			signalRepository: sock.signalRepository,
			logger,
			options: {},
			getMessage: async () => undefined
		}
	)
}

const linkedProfile: BinaryNode = {
	tag: 'notification',
	attrs: { id: 'linked', from: 's.whatsapp.net', type: 'mex', t: '1' },
	content: [
		{
			tag: 'mex',
			attrs: {},
			content: Buffer.from(
				JSON.stringify({
					operation: 'NotificationLinkedProfilesUpdates',
					updates: [{ jid: LID, added_profiles: [{ pn: PN }] }]
				})
			)
		}
	]
}

/** The receipts and acks for a stanza. */
const answersTo = ({ sent }: Pair, id: string) =>
	sent.filter(({ tag, attrs }) => (tag === 'ack' || tag === 'receipt') && attrs.id === id)

const collectTexts = ({ sock }: Pair) => {
	const texts: string[] = []
	sock.ev.on('messages.upsert', ({ messages }) => {
		for (const { message } of messages) if (message?.conversation) texts.push(message.conversation)
	})
	return texts
}

jest.setTimeout(60_000)

describe('a session moves to its LID together with its pair', () => {
	let pair: Pair
	beforeEach(async () => {
		pair = await makePair()
	})
	afterEach(() => pair.sock.end(undefined))

	it('when a device lookup tells the LID', async () => {
		await pair.sock.getUSyncDevices([PN], false, false)
		await pair.expectMoved()
	})

	it('and a device lookup still answers when the pair cannot be saved', async () => {
		pair.failSaves(data => 'lid-mapping' in data)
		const devices = await pair.sock.getUSyncDevices([PN], false, false)
		expect(devices.length).toBeGreaterThan(0)
		expect(pair.rows.has(`session/${PN_ROW}`)).toBe(true)
		expect(pair.rows.has('lid-mapping/5511888888888')).toBe(false)
	})

	it('when the LID is looked up to encrypt', async () => {
		expect(await pair.sock.signalRepository.validateSession(PN)).toEqual({ exists: true })
		await pair.expectMoved()
	})

	it('when history sync brings the pair', async () => {
		await receiveHistory(pair, [{ pn: PN, lid: LID }])
		await pair.expectMoved()
	})

	it('when a linked profile is added', async () => {
		pair.ws.emit('CB:notification', linkedProfile)
		for (let i = 0; i < 100 && !pair.rows.has('lid-mapping/5511888888888'); i++) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		await pair.expectMoved()
	})

	it('when a linked profile is added, after one whose pair cannot be saved', async () => {
		pair.failSaves(data => Object.keys(data['lid-mapping'] ?? {}).some(id => id.startsWith('5511666666666')))
		const updates = [
			{ jid: '1666666666666@lid', added_profiles: [{ pn: '5511666666666@s.whatsapp.net' }] },
			{ jid: LID, added_profiles: [{ pn: PN }] }
		]
		const content = Buffer.from(JSON.stringify({ operation: 'NotificationLinkedProfilesUpdates', updates }))
		pair.ws.emit('CB:notification', { ...linkedProfile, content: [{ tag: 'mex', attrs: {}, content }] })
		for (let i = 0; i < 100 && !pair.rows.has('lid-mapping/5511888888888'); i++) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		expect(pair.rows.has('lid-mapping/5511666666666')).toBe(false)
		await pair.expectMoved()
	})

	it('when an app emits the pair', async () => {
		pair.sock.ev.emit('lid-mapping.update', { pn: PN, lid: LID })
		for (let i = 0; i < 100 && !pair.rows.has('lid-mapping/5511888888888'); i++) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		await pair.expectMoved()
	})

	it('and a pair that is known already reads nothing', async () => {
		const { lidMapping } = pair.sock.signalRepository
		await lidMapping.storeLIDPNMappings([{ pn: PN, lid: LID }])
		pair.reads.length = 0
		await lidMapping.storeLIDPNMappings([{ pn: PN, lid: LID }])
		expect(pair.reads).toEqual([])
	})
})

describe('while an app keeps the session locked for a long time', () => {
	const unhandled = jest.fn()
	let pair: Pair
	let unlock: () => Promise<void>

	beforeEach(async () => {
		pair = await makePair()
		unhandled.mockClear()
		process.on('unhandledRejection', unhandled)
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
		let release!: () => void
		const released = new Promise<void>(resolve => (release = resolve))
		await new Promise<void>(locked => {
			const app = pair.sock.authState.keys.transactWith!({ records: [{ type: 'session', id: PN_ROW }] }, async () => {
				locked()
				await released
			})
			unlock = async () => {
				release()
				await app
			}
		})
	})

	afterEach(async () => {
		await unlock()
		jest.useRealTimers()
		await new Promise(resolve => setTimeout(resolve, 20))
		process.off('unhandledRejection', unhandled)
		await pair.sock.end(undefined)
		expect(unhandled).not.toHaveBeenCalled()
	})

	/** Lets the time pass, second by second, until something is there or the seconds are over. */
	const pass = async (seconds: number, isThere: () => unknown = () => false) => {
		for (let i = 0; i < seconds && !isThere(); i++) {
			jest.advanceTimersByTime(1_000)
			// setImmediate stays real in all runtimes; the socket needs a few turns for one step
			for (let turn = 0; turn < 30; turn++) await new Promise(resolve => setImmediate(resolve))
		}
	}

	it('asks again for a message that came with the LID', async () => {
		const texts = collectTexts(pair)
		const message = await pair.messageFrom(LID, 'with the LID')
		pair.ws.emit('CB:message', message)
		await pass(200, () => answersTo(pair, 'with the LID').length)
		expect(answersTo(pair, 'with the LID')).toMatchObject([{ tag: 'receipt', attrs: { type: 'retry' } }])

		await unlock()
		pair.ws.emit('CB:message', message)
		await pass(20, () => texts.length)
		pair.ws.emit('CB:message', message)
		await pass(20)
		expect(texts).toEqual(['with the LID'])
	})

	it('keeps the new session of a contact that was asked again, and joins the old one to it', async () => {
		const texts = collectTexts(pair)
		await pair.startNewSession()
		pair.ws.emit('CB:message', await pair.messageFrom(LID, 'on a new session'))
		await pass(200, () => texts.length && answersTo(pair, 'on a new session').length)
		expect(texts).toEqual(['on a new session'])
		expect(pair.rows.has(`session/${PN_ROW}`)).toBe(true)
		expect(pair.rows.has(`session/${LID_ROW}`)).toBe(true)

		await unlock()
		pair.ws.emit('CB:message', await pair.messageFrom(LID, 'after the lock'))
		await pass(20, () => texts.length > 1)
		expect(texts).toEqual(['on a new session', 'after the lock'])
		expect(pair.rows.has(`session/${PN_ROW}`)).toBe(false)
		// the new session is the one we send with, as the contact has no other
		await pair.expectContactReadsUs()
		// the old one still opens what was on its way
		expect(await pair.openLate()).toBe('on its way')
		// that makes it the current one, as in any session row, until the contact writes again
		pair.ws.emit('CB:message', await pair.messageFrom(LID, 'once more'))
		await pass(20, () => texts.length > 2)
		expect(texts).toEqual(['on a new session', 'after the lock', 'once more'])
		await pair.expectContactReadsUs()
	})

	it('opens a message that came with the phone number once the session is free', async () => {
		const texts = collectTexts(pair)
		const message = await pair.messageFrom(PN, 'with the number')
		pair.ws.emit('CB:message', message)
		await pass(200)
		// it isn't answered, so the server still has it
		expect(answersTo(pair, 'with the number')).toEqual([])

		await unlock()
		await pass(20, () => texts.length && answersTo(pair, 'with the number').length)
		expect(texts).toEqual(['with the number'])
		const answers = answersTo(pair, 'with the number')
		expect(answers.map(({ tag }) => tag)).toEqual(['receipt'])
		expect(answers[0]!.attrs.type).not.toBe('retry')

		pair.ws.emit('CB:message', message)
		await pass(20)
		expect(texts).toEqual(['with the number'])
	})

	it.each(['message', 'resend'])('sends a direct %s once, with the session at the phone number', async what => {
		let isDone = false
		const sending = pair.sock.relayMessage(
			PN,
			{ conversation: 'direct' },
			{ messageId: 'direct', ...(what === 'resend' && { participant: { jid: PN, count: 1 } }) }
		)
		void sending.then(
			() => (isDone = true),
			() => (isDone = true)
		)
		await pass(200, () => isDone)
		expect(isDone).toBe(false)

		await unlock()
		await pass(20, () => isDone)
		await sending
		await pass(20, () => pair.sent.some(({ tag }) => tag === 'message'))
		const messages = pair.sent.filter(({ tag }) => tag === 'message')
		expect(messages).toHaveLength(1)
		const copies =
			what === 'resend'
				? messages
				: getBinaryNodeChildren(getBinaryNodeChild(messages[0], 'participants'), 'to').filter(
						({ attrs }) => !attrs.jid!.startsWith('5511999999999')
					)
		expect(copies.map(({ attrs }) => attrs.jid ?? attrs.to)).toEqual([PN])
		expect(await pair.readByContact(getBinaryNodeChild(copies[0], 'enc')!)).toBe('direct')
	})

	it('sends to a group with 50 new contacts once the session is free, and leaves nobody out', async () => {
		let isDone = false
		const sending = pair.sock.relayMessage(GROUP, { conversation: 'to all' }, { messageId: 'to-all' })
		void sending.then(
			() => (isDone = true),
			() => (isDone = true)
		)
		await pass(200, () => isDone)
		expect(isDone).toBe(false)

		await unlock()
		await pass(20, () => isDone)
		await sending
		await pass(20, () => pair.sent.some(({ tag }) => tag === 'message'))
		const message = pair.sent.find(({ tag, attrs }) => tag === 'message' && attrs.id === 'to-all')
		const recipients = getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to').map(
			({ attrs }) => attrs.jid
		)
		const contacts = recipients.filter(jid => !jid!.startsWith('5511999999999'))
		expect(contacts.sort()).toEqual([PN, ...OTHERS.map(({ pn }) => pn)].sort())
	})

	it('still gives the app a history sync, and saves the other pairs of it', async () => {
		const received = jest.fn()
		pair.sock.ev.on('messaging-history.set', received)
		const receiving = receiveHistory(pair, [{ pn: PN, lid: LID }, OTHERS[0]!])
		let isDone = false
		void receiving.then(() => (isDone = true))
		await pass(200, () => isDone)
		await receiving
		// until the login has finished, events are held back
		pair.sock.ev.flush()
		expect(received).toHaveBeenCalledTimes(1)
		expect(pair.rows.get('lid-mapping/5511700000010')).toBe(OTHERS[0]!.lid.split('@')[0])
		expect(pair.rows.has('lid-mapping/5511888888888')).toBe(false)
	})

	it('answers a lookup as for an unknown number, and asks again the next time', async () => {
		const { lidMapping } = pair.sock.signalRepository
		const [known, unknown] = [OTHERS[0]!, '5511600000000@s.whatsapp.net']
		const calls = Promise.all([
			lidMapping.getLIDsForPNs([PN]),
			lidMapping.getLIDsForPNs([PN]),
			lidMapping.getLIDsForPNs([PN, known.pn]),
			lidMapping.getLIDsForPNs([unknown]),
			lidMapping.getLIDsForPNs([unknown, known.pn])
		])
		let results: Awaited<typeof calls> | undefined
		void calls.then(value => (results = value))
		await pass(200, () => results)
		expect(results).toEqual([null, null, [known], null, [known]])

		await unlock()
		expect(await lidMapping.getLIDForPN(PN)).toBe(LID)
		await pair.expectMoved()
	})

	it('goes on wherever else the pair comes from, and moves the session the next time', async () => {
		pair.sock.ev.emit('lid-mapping.update', { pn: PN, lid: LID })
		pair.ws.emit('CB:notification', linkedProfile)
		const calls = Promise.all([
			pair.sock.getUSyncDevices([PN], false, false),
			pair.sock.signalRepository.lidMapping.getLIDForPN(PN),
			pair.sock.signalRepository.validateSession(PN)
		])
		let results: Awaited<typeof calls> | undefined
		void calls.then(value => (results = value))
		await pass(300, () => results && answersTo(pair, 'linked').length)
		expect(results).toMatchObject([[{ user: '5511888888888' }], null, { exists: true }])
		expect(answersTo(pair, 'linked')).toMatchObject([{ tag: 'ack' }])

		await unlock()
		await pair.sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: PN, lid: LID }])
		await pair.expectMoved()
	})
})

describe('a message that comes while the store cannot save', () => {
	it.each([PN, LID])('is read when only the pair is not saved, from %s', async from => {
		const pair = await makePair()
		try {
			const texts = collectTexts(pair)
			pair.server.lidKnown = false
			pair.failSaves(data => !!data['lid-mapping'])
			pair.ws.emit('CB:message', await pair.messageFrom(from, 'without a pair'))
			for (let i = 0; i < 500 && !texts.length; i++) await new Promise(resolve => setTimeout(resolve, 5))
			expect(texts).toEqual(['without a pair'])
			expect(pair.rows.has('lid-mapping/5511888888888')).toBe(false)
			expect(pair.rows.has(`session/${LID_ROW}`)).toBe(true)
		} finally {
			await pair.sock.end(undefined)
		}
	})

	it.each([true, false])('is asked for again (the server gives the LID: %s)', async lidKnown => {
		const pair = await makePair()
		const until = async (isThere: () => unknown) => {
			for (let i = 0; i < 500 && !isThere(); i++) await new Promise(resolve => setTimeout(resolve, 5))
		}

		try {
			const texts = collectTexts(pair)
			pair.server.lidKnown = lidKnown
			pair.failSaves(() => true)
			const message = await pair.messageFrom(PN, 'not saved')
			pair.ws.emit('CB:message', message)
			await until(() => answersTo(pair, 'not saved').length)
			expect(answersTo(pair, 'not saved')).toMatchObject([{ tag: 'receipt', attrs: { type: 'retry' } }])
			expect(texts).toEqual([])

			pair.failSaves(() => false)
			pair.ws.emit('CB:message', message)
			await until(() => texts.length)
			expect(texts).toEqual(['not saved'])
		} finally {
			await pair.sock.end(undefined)
		}
	})
})
