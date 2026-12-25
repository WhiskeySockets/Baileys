/**
 * Every way Baileys learns the LID of a phone number, with a session under the number. The session has to move
 * with the pair: once that is saved, it is only looked for at the LID.
 */
import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { deflateSync } from 'zlib'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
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
const { default: processMessage } = await import('../../Utils/process-message')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PN = '5511888888888@s.whatsapp.net'
const LID = '222222222222222@lid'
const PN_ROW = '5511888888888.0'
const LID_ROW = '222222222222222_1.0'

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
	const server = { lidKnown: false }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
		auth: { creds, keys }
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const answer = (node: BinaryNode) => {
		const { id } = node.attrs
		if (node.tag !== 'iq' || !id) return
		const usync = getBinaryNodeChild(node, 'usync')
		const users = usync ? getBinaryNodeChildren(getBinaryNodeChild(usync, 'list'), 'user') : []
		const list: BinaryNode = {
			tag: 'list',
			attrs: {},
			content: users.map(
				({ attrs }): BinaryNode => ({
					tag: 'user',
					attrs: { jid: attrs.jid! },
					content: [
						{
							tag: 'devices',
							attrs: {},
							content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }]
						},
						...(server.lidKnown ? [{ tag: 'lid', attrs: { val: LID } }] : [])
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

	const expectMoved = async () => {
		expect(rows.get('lid-mapping/5511888888888')).toBe('222222222222222')
		expect(rows.has(`session/${PN_ROW}`)).toBe(false)
		expect(Buffer.from(await ours.decryptMessage({ jid: LID, ...late })).toString()).toBe('on its way')
		for (const jid of [PN, LID]) {
			const sent = await ours.encryptMessage({ jid, data: Buffer.from(jid) })
			expect(sent.type).toBe('msg')
			expect(Buffer.from(await contact.decryptMessage({ jid: ME_LID, ...sent })).toString()).toBe(jid)
		}
	}

	return { sock, ws, creds, rows, reads, failSaves, expectMoved }
}

jest.setTimeout(60_000)

describe('a session moves to its LID together with its pair', () => {
	let pair: Awaited<ReturnType<typeof makePair>>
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
		const history = proto.HistorySync.encode({
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			phoneNumberToLidMappings: [{ pnJid: PN, lidJid: LID }]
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
				ev: pair.sock.ev,
				creds: pair.creds,
				keyStore: pair.sock.authState.keys as any,
				signalRepository: pair.sock.signalRepository,
				logger,
				options: {},
				getMessage: async () => undefined
			}
		)
		await pair.expectMoved()
	})

	it('when a linked profile is added', async () => {
		pair.ws.emit('CB:notification', {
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
		} satisfies BinaryNode)
		for (let i = 0; i < 100 && !pair.rows.has('lid-mapping/5511888888888'); i++) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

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
