import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type {
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction,
	SocketConfig
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { generateSignalPubKey } from '../../Utils/crypto'
import { withMemberInsert } from '../../Utils/member-pairs'
import {
	type BinaryNode,
	decodeBinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	S_WHATSAPP_NET
} from '../../WABinary'

let onOutgoingFrame: ((frame: Uint8Array) => void) | undefined

class FakeSocketClient extends AbstractSocketClient {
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
	async close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (data instanceof Uint8Array && onOutgoingFrame) {
			onOutgoingFrame(data)
		}

		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { makeSocket } = await import('../../Socket/socket')
const { USyncContactProtocol } = await import('../../WAUSync')

const logger = P({ level: 'silent' })

const decodeHandshakeFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	// First Noise frame before transport starts with the 4-byte WA header + 3-byte length; subsequent frames have 3-byte length.
	const offset = frame[0] === 87 && frame[1] === 65 ? 7 : 3
	return decodeBinaryNode(Buffer.from(frame.subarray(offset)))
}

const makeMemoryKeys = () => {
	const data: Record<string, Record<string, unknown>> = {}
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket = data[type] || {}
			const out: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = bucket[id]
				if (value !== undefined && value !== null) {
					out[id] = value as SignalDataTypeMap[typeof type]
				}
			}

			return out
		},
		set: async (update: SignalDataSet) => {
			for (const type of Object.keys(update)) {
				data[type] ||= {}
				const bucket = update[type as keyof SignalDataSet]!
				for (const id of Object.keys(bucket)) {
					const value = (bucket as Record<string, unknown>)[id]
					if (value === null) {
						delete data[type]![id]
					} else {
						data[type]![id] = value
					}
				}
			}
		}
	}
	return { keys, data }
}

const usyncResult = (id: string, users: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', from: S_WHATSAPP_NET, id },
	content: [
		{
			tag: 'usync',
			attrs: { context: 'interactive', mode: 'query', last: 'true', index: '0' },
			content: [
				{ tag: 'result', attrs: {} },
				{ tag: 'list', attrs: {}, content: users }
			]
		}
	]
})

describe('onWhatsApp with LIDs and PN-LID resolution (#1522)', () => {
	const sockets: Array<ReturnType<typeof makeSocket>> = []

	afterEach(async () => {
		onOutgoingFrame = undefined
		while (sockets.length) {
			await sockets.pop()!.destroy()
		}
	})

	const makeTestSocket = (
		responder: (iq: BinaryNode) => BinaryNode,
		config: Partial<SocketConfig> = {},
		insert?: Parameters<typeof withMemberInsert>[1]
	) => {
		const { keys, data } = makeMemoryKeys()
		if (insert) withMemberInsert(keys, insert)
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:1@s.whatsapp.net', name: 'Me' }
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			logger,
			autoConnect: false,
			defaultQueryTimeoutMs: 500,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
			...config
		})
		sockets.push(sock)

		const sentIqs: BinaryNode[] = []
		onOutgoingFrame = frame => {
			void decodeHandshakeFrame(frame).then(iq => {
				sentIqs.push(iq)
				const reply = responder(iq)
				queueMicrotask(() => {
					sock.ws.emit(`TAG:${iq.attrs.id}`, reply)
				})
			})
		}

		return { sock, data, sentIqs, keys }
	}

	it('resolves a LID via USync, parses pn_jid, stores the mapping, and returns jid/exists/lid', async () => {
		const LID = '20641234567890@lid'
		const PN = '595981123456@s.whatsapp.net'
		const { sock, sentIqs } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: LID, pn_jid: PN },
					content: [{ tag: 'lid', attrs: { val: LID } }]
				}
			])
		)

		const res = await sock.onWhatsApp(LID)
		expect(res).toEqual([{ jid: PN, exists: true, lid: LID }])

		expect(sentIqs).toHaveLength(1)
		const usync = getBinaryNodeChild(sentIqs[0], 'usync')
		const queryNode = getBinaryNodeChild(usync, 'query')
		expect(getBinaryNodeChild(queryNode, 'contact')).toBeUndefined()
		const users = getBinaryNodeChildren(getBinaryNodeChild(usync, 'list'), 'user')
		expect(users).toHaveLength(1)
		expect(users[0]?.attrs.jid).toBe(LID)

		expect(await sock.signalRepository.lidMapping.getLIDForPN(PN)).toBe(LID)
	})

	it('returns exists: true with LID as jid when server hides pn_jid and no local PN mapping exists', async () => {
		const LID = '20641234567891@lid'
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: LID },
					content: [{ tag: 'lid', attrs: { val: LID } }]
				}
			])
		)

		const res = await sock.onWhatsApp(LID)
		expect(res).toEqual([{ jid: LID, exists: true, lid: LID }])
	})

	it('falls back to a locally stored PN mapping when server confirms LID without pn_jid', async () => {
		const LID = '20641234567892@lid'
		const PN = '595981123457@s.whatsapp.net'
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: LID },
					content: [{ tag: 'lid', attrs: { val: LID } }]
				}
			])
		)

		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: LID, pn: PN }])

		const res = await sock.onWhatsApp(LID)
		expect(res).toEqual([{ jid: PN, exists: true, lid: LID }])
	})

	it('returns empty array for a non-existent LID when server returns a 404 protocol error', async () => {
		const LID = '99999999999999@lid'
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: LID },
					content: [
						{ tag: 'lid', attrs: {}, content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }] }
					]
				}
			])
		)

		const res = await sock.onWhatsApp(LID)
		expect(res).toEqual([])
	})

	it('returns lid alongside jid for phone queries and stores the PN-LID mapping', async () => {
		const LID = '20641234567893@lid'
		const PN = '595981123458@s.whatsapp.net'
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: PN },
					content: [
						{ tag: 'contact', attrs: { type: 'in' }, content: '+595981123458' },
						{ tag: 'lid', attrs: { val: LID } }
					]
				}
			])
		)

		const res = await sock.onWhatsApp('+595981123458')
		expect(res).toEqual([{ jid: PN, exists: true, lid: LID }])
		expect(await sock.signalRepository.lidMapping.getLIDForPN(PN)).toBe(LID)
	})

	it('supports mixed phone number and LID arguments in a single onWhatsApp call', async () => {
		const LID_1 = '20641234567894@lid'
		const PN_1 = '595981123459@s.whatsapp.net'
		const LID_2 = '20641234567895@lid'
		const PN_2 = '595981123460@s.whatsapp.net'

		const { sock, sentIqs } = makeTestSocket(iq => {
			const usync = getBinaryNodeChild(iq, 'usync')
			const hasContact = !!getBinaryNodeChild(getBinaryNodeChild(usync, 'query'), 'contact')
			if (hasContact) {
				return usyncResult(iq.attrs.id!, [
					{
						tag: 'user',
						attrs: { jid: PN_1 },
						content: [
							{ tag: 'contact', attrs: { type: 'in' }, content: '+595981123459' },
							{ tag: 'lid', attrs: { val: LID_1 } }
						]
					}
				])
			}

			return usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: LID_2, pn_jid: PN_2 },
					content: [{ tag: 'lid', attrs: { val: LID_2 } }]
				}
			])
		})

		const res = await sock.onWhatsApp(PN_1, LID_2)
		expect(sentIqs).toHaveLength(2)
		expect(res).toEqual([
			{ jid: PN_1, exists: true, lid: LID_1 },
			{ jid: PN_2, exists: true, lid: LID_2 }
		])
	})

	it('uses the phone number found in the same call when the LID reply has none', async () => {
		const LID = '20641234567896@lid'
		const PN = '595981123461@s.whatsapp.net'
		const { sock } = makeTestSocket(iq => {
			const query = getBinaryNodeChild(getBinaryNodeChild(iq, 'usync'), 'query')
			const lid: BinaryNode = { tag: 'lid', attrs: { val: LID } }
			return usyncResult(iq.attrs.id!, [
				getBinaryNodeChild(query, 'contact')
					? {
							tag: 'user',
							attrs: { jid: PN },
							content: [{ tag: 'contact', attrs: { type: 'in' }, content: '+595981123461' }, lid]
						}
					: { tag: 'user', attrs: { jid: LID }, content: [lid] }
			])
		})

		const found = { jid: PN, exists: true, lid: LID }
		expect(await sock.onWhatsApp(PN, LID)).toEqual([found, found])
	})

	const PAIR = { lid: '20641234567898@lid', pn: '595981123463@s.whatsapp.net' }
	const phoneReply = (iq: BinaryNode) =>
		usyncResult(iq.attrs.id!, [
			{
				tag: 'user',
				attrs: { jid: PAIR.pn },
				content: [
					{ tag: 'contact', attrs: { type: 'in' }, content: '+595981123463' },
					{ tag: 'lid', attrs: { val: PAIR.lid } }
				]
			}
		])

	it('moves the session to the LID before saving a new pair, and only once', async () => {
		const { sock } = makeTestSocket(phoneReply)
		const { lidMapping } = sock.signalRepository
		jest.spyOn(sock.signalRepository, 'pnsWithSession').mockImplementation(async pns => pns)
		const savedAtMigration: (string | null)[] = []
		const migrate = jest.spyOn(sock.signalRepository, 'migrateSession').mockImplementation(async () => {
			savedAtMigration.push(await lidMapping.getPNForLID(PAIR.lid))
			return { migrated: 1, skipped: 0, total: 1 }
		})

		await sock.onWhatsApp(PAIR.pn)
		expect(savedAtMigration).toEqual([null])
		expect(await lidMapping.getPNForLID(PAIR.lid)).toBe('595981123463:0@s.whatsapp.net')
		await sock.onWhatsApp(PAIR.pn)
		expect(migrate).toHaveBeenCalledTimes(1)
		expect(migrate).toHaveBeenCalledWith(PAIR.pn, PAIR.lid)
	})

	it.each([false, true])('saves each pair before moving the next session (first save fails: %s)', async fails => {
		const pairs = [PAIR, { lid: '20641234567800@lid', pn: '595981123464@s.whatsapp.net' }]
		const { sock } = makeTestSocket(iq =>
			usyncResult(
				iq.attrs.id!,
				pairs.map(
					({ lid, pn }): BinaryNode => ({
						tag: 'user',
						attrs: { jid: pn },
						content: [
							{ tag: 'contact', attrs: { type: 'in' } },
							{ tag: 'lid', attrs: { val: lid } }
						]
					})
				)
			)
		)
		const { lidMapping } = sock.signalRepository
		if (fails) jest.spyOn(lidMapping, 'storeLIDPNMappings').mockRejectedValueOnce(new Error('store is down'))
		jest.spyOn(sock.signalRepository, 'pnsWithSession').mockImplementation(async pns => pns)
		const firstSaved: boolean[] = []
		jest.spyOn(sock.signalRepository, 'migrateSession').mockImplementation(async () => {
			firstSaved.push(!!(await lidMapping.getPNForLID(PAIR.lid)))
			return { migrated: 1, skipped: 0, total: 1 }
		})

		await sock.onWhatsApp(...pairs.map(({ pn }) => pn))
		expect(firstSaved).toEqual([false, !fails])
		for (const { lid } of pairs) expect(await lidMapping.getPNForLID(lid)).toBeTruthy()
	})

	it('only tries to move sessions of contacts that may have one', async () => {
		const { sock, data } = makeTestSocket(phoneReply)
		const stranger = { lid: '20641234567801@lid', pn: '595981123465@s.whatsapp.net' }
		data['device-list'] = { '595981123463': ['0'] }
		const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')

		await sock.learnLIDMappings([stranger, PAIR])
		expect(migrate.mock.calls).toEqual([[PAIR.pn, PAIR.lid]])
		for (const { lid } of [stranger, PAIR]) {
			expect(await sock.signalRepository.lidMapping.getPNForLID(lid)).toBeTruthy()
		}
	})

	it('tries every new pair when a custom repository cannot tell who has a session', async () => {
		const { sock } = makeTestSocket(phoneReply)
		sock.signalRepository.pnsWithSession = undefined
		const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')

		await sock.learnLIDMappings([PAIR])
		expect(migrate).toHaveBeenCalledTimes(1)
	})

	const members = Array.from({ length: 128 }, (_, i) => ({
		pn: `${15550000000 + i}@s.whatsapp.net`,
		lid: `${200000000000000 + i}@lid`
	}))

	it('reads each key type once on a get/set store and skips devices without sessions', async () => {
		const { sock, keys, data } = makeTestSocket(phoneReply)
		data['device-list'] = { '15550000000': ['0', '4'], '15550000001': ['0', '99'], '15550000002': ['0'] }
		data.session = { '15550000000.4_status': Buffer.of(1), '15550000001_128.99': Buffer.of(2) }
		const get = jest.spyOn(keys, 'get')
		const set = jest.spyOn(keys, 'set')
		const migrate = jest
			.spyOn(sock.signalRepository, 'migrateSession')
			.mockResolvedValue({ migrated: 0, skipped: 1, total: 1 })
		await sock.learnLIDMappings(members)
		expect(get.mock.calls.map(([type]) => type).sort()).toEqual(['device-list', 'lid-mapping', 'session'])
		expect(set).toHaveBeenCalledTimes(1)
		expect(migrate.mock.calls).toEqual(members.slice(0, 2).map(({ pn, lid }) => [pn, lid]))
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(256)
		await sock.learnLIDMappings(members)
		expect(get).toHaveBeenCalledTimes(3)
		expect(set).toHaveBeenCalledTimes(1)
	})

	it('still checks a companion when the list also contains the same user without a device', async () => {
		const { sock, data } = makeTestSocket(phoneReply)
		const companion = { pn: '15550000000:4@s.whatsapp.net', lid: members[0]!.lid }
		data.session = { '15550000000.4_status': Buffer.of(1) }
		const migrate = jest
			.spyOn(sock.signalRepository, 'migrateSession')
			.mockResolvedValue({ migrated: 1, skipped: 0, total: 1 })
		await sock.learnLIDMappings([companion, ...members])
		expect(migrate.mock.calls).toEqual([[companion.pn, companion.lid]])
	})

	it('retries the failed immediate save of a moved member without publishing the pair twice', async () => {
		const { sock, keys, data } = makeTestSocket(phoneReply)
		data.session = { '15550000000.0': Buffer.of(1), '15550000001.0': Buffer.of(2) }
		const updates = jest.fn()
		sock.ev.on('lid-mapping.update', updates)
		jest.spyOn(keys, 'set').mockImplementationOnce(async () => {
			throw new Error('first write failed')
		})
		const migrate = jest
			.spyOn(sock.signalRepository, 'migrateSession')
			.mockResolvedValue({ migrated: 1, skipped: 0, total: 1 })
		await sock.learnLIDMappings(members)
		expect(migrate).toHaveBeenCalledTimes(2)
		expect(updates).toHaveBeenCalledTimes(members.length)
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(members.length * 2)
	})

	it('saves overlapping lists in order and removes the previous reverse mapping', async () => {
		const { sock, keys, data } = makeTestSocket(phoneReply)
		const set = jest.spyOn(keys, 'set')
		const newer = [{ pn: members[0]!.pn, lid: '300000000000001@lid' }, ...members.slice(1)]
		await Promise.all([sock.learnLIDMappings(members), sock.learnLIDMappings(newer)])
		expect(set).toHaveBeenCalledTimes(2)
		expect(set.mock.calls[1]?.[0]['lid-mapping']).toEqual({
			'15550000000': '300000000000001',
			'300000000000001_reverse': '15550000000',
			'200000000000000_reverse': null
		})
		expect(data['lid-mapping']?.['200000000000000_reverse']).toBeUndefined()
		expect(await sock.signalRepository.lidMapping.getPNForLID(members[0]!.lid)).toBeNull()
	})

	it('saves a list after one that failed', async () => {
		const { sock, keys, data } = makeTestSocket(phoneReply)
		jest.spyOn(keys, 'set').mockImplementationOnce(async () => {
			throw new Error('disk full')
		})
		const results = await Promise.allSettled([
			sock.learnLIDMappings(members.slice(0, 64)),
			sock.learnLIDMappings(members.slice(64))
		])
		expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(128)
	})

	it('saves a list in a transaction that has a session another list waits for', async () => {
		const { sock, data } = makeTestSocket(phoneReply)
		data.session = { '15550000000.0': Buffer.of(1) }
		const keys = sock.authState.keys as SignalKeyStoreWithRecordTransaction
		let goOn = () => {}

		const waits = new Promise<void>(resolve => (goOn = resolve))
		const holding = keys.transactWith({ records: [{ type: 'session', id: '15550000000.0' }] }, async () => {
			await waits
			await sock.learnLIDMappings(members.slice(64))
		})
		const waiting = sock.learnLIDMappings(members.slice(0, 64))
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(data['lid-mapping']).toBeUndefined()
		goOn()
		await Promise.all([holding, waiting])
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(256)
	})

	it('keeps a newer pair that is saved in a transaction while an older list waits', async () => {
		const { sock, data } = makeTestSocket(phoneReply)
		const older = sock.learnLIDMappings(members)
		const newer = { pn: members[0]!.pn, lid: '300000000000001@lid' }
		await sock.authState.keys.transaction(() => sock.learnLIDMappings([newer]), 'app')
		await older
		expect(await sock.signalRepository.lidMapping.getLIDForPN(newer.pn)).toBe(newer.lid)
		expect(data['lid-mapping']).toMatchObject({
			'15550000000': '300000000000001',
			'300000000000001_reverse': '15550000000'
		})
		expect(await sock.signalRepository.lidMapping.getPNForLID(members[0]!.lid)).toBeNull()
	})

	it("saves one list after the other in an app's own pair store that knows no turns", async () => {
		const { sock, data } = makeTestSocket(phoneReply)
		const { lidMapping } = sock.signalRepository
		lidMapping.savePairs = undefined
		let goOn = () => {}

		const waits = new Promise<null>(resolve => (goOn = () => resolve(null)))
		// the first list is slow
		const begin = jest.spyOn(lidMapping, 'getLIDsForPNs').mockReturnValueOnce(waits)
		const newer = [{ pn: members[0]!.pn, lid: '300000000000001@lid' }, ...members.slice(1)]
		const saved = Promise.all([sock.learnLIDMappings(members), sock.learnLIDMappings(newer)])
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(begin).toHaveBeenCalledTimes(1)
		goOn()
		await saved
		expect(data['lid-mapping']?.['15550000000']).toBe('300000000000001')
	})

	/** the keys that another device gives to start a session with it */
	const newSession = () => {
		const { registrationId, signedIdentityKey, signedPreKey } = initAuthCreds()
		return {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
	}

	const noReply = (iq: BinaryNode) => usyncResult(iq.attrs.id!, [])

	it.each([
		['before the list is checked', 128],
		['before the list is checked', 1],
		['after the list was checked', 128],
		['after the list was checked', 1]
	] as const)('moves a session that is saved during a list, begun %s (%s members)', async (begun, size) => {
		const { sock, keys, data } = makeTestSocket(noReply)
		data['device-list'] = { '15550000000': ['0'] }
		const { set } = keys
		const early = begun === 'before the list is checked'
		let goOn = () => {}

		const waits = new Promise<void>(resolve => (goOn = resolve))
		let firstBegins = () => {}

		const begins = new Promise<void>(resolve => (firstBegins = resolve))
		keys.set = async update => {
			if (update[early ? 'session' : 'lid-mapping']) {
				firstBegins()
				await waits
			}

			await set(update)
		}

		const { pn, lid } = members[0]!
		const setUp = () => sock.signalRepository.injectE2ESession({ jid: pn, session: newSession() })
		const saveList = () => sock.learnLIDMappings(members.slice(0, size))
		const first = early ? setUp() : saveList()
		await begins
		const second = early ? saveList() : setUp()
		// long enough for the second one to do all it can meanwhile
		setTimeout(goOn, 50)
		await Promise.all([first, second])
		expect(Object.keys(data.session!)).toEqual(['200000000000000_1.0'])
		expect(await sock.signalRepository.validateSession(lid)).toEqual({ exists: true })
	})

	it('moves a session that is being saved while the pair is saved on its own', async () => {
		const { sock, keys, data } = makeTestSocket(noReply)
		const { set } = keys
		const [member] = members
		let begun = () => {}

		const begins = new Promise<void>(resolve => (begun = resolve))
		keys.set = async update => {
			if (update.session) {
				begun()
				await new Promise(resolve => setTimeout(resolve, 50))
			}

			await set(update)
		}

		const setUp = sock.signalRepository.injectE2ESession({ jid: member!.pn, session: newSession() })
		await begins
		await Promise.all([setUp, sock.learnLIDMappings([member!])])
		expect(Object.keys(data.session!)).toEqual(['200000000000000_1.0'])
	})

	it.each([false, true])(
		'moves a session from before the list once (saved in another transaction: %s)',
		async nested => {
			const { sock, data } = makeTestSocket(noReply)
			const { signalRepository, authState } = sock
			const keys = authState.keys as SignalKeyStoreWithRecordTransaction
			const { pn, lid } = members[0]!
			const setUp = () => signalRepository.injectE2ESession({ jid: pn, session: newSession() })
			await (nested ? keys.transaction(setUp, 'test') : setUp())
			const migrate = jest.spyOn(signalRepository, 'migrateSession')
			await sock.learnLIDMappings(members)
			expect(migrate.mock.calls).toEqual([[pn, lid]])
			expect(Object.keys(data.session!)).toEqual(['200000000000000_1.0'])
		}
	)

	it('moves a session with the next list when the move failed, and all others at once', async () => {
		const { sock, keys, data } = makeTestSocket(noReply)
		const { set } = keys
		let secondMoved = false
		let pairsSaved = () => {}

		const saved = new Promise<void>(resolve => (pairsSaved = resolve))
		keys.set = async changes => {
			if (changes.session) await saved
			await set(changes)
			if (changes['lid-mapping']) pairsSaved()
		}

		const migrate = jest
			.spyOn(sock.signalRepository, 'migrateSession')
			.mockResolvedValue({ migrated: 1, skipped: 0, total: 1 })
			.mockRejectedValueOnce(new Error('disk full'))
			.mockImplementationOnce(async () => {
				await new Promise(resolve => setTimeout(resolve, 20))
				secondMoved = true
				return { migrated: 1, skipped: 0, total: 1 }
			})
		const [first, second] = members.map(({ pn, lid }) => [pn, lid])
		// an app can save sessions itself, without a transaction
		const session = { '15550000000.0': Buffer.of(1), '15550000001.0': Buffer.of(2) }
		const list = sock.learnLIDMappings(members)
		const results = await Promise.allSettled([list, sock.authState.keys.set({ session })])
		expect(results).toMatchObject([{ reason: { message: 'disk full' } }, { status: 'fulfilled' }])
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(256)
		expect(migrate.mock.calls).toEqual([first, second])
		// also when the list is part of a transaction, which ends with it
		expect(secondMoved).toBe(true)
		await sock.learnLIDMappings(members.slice(2))
		expect(migrate).toHaveBeenCalledTimes(2)
		await sock.learnLIDMappings(members)
		expect(migrate.mock.calls).toEqual([first, second, first])
		await sock.learnLIDMappings(members)
		expect(migrate).toHaveBeenCalledTimes(3)
	})

	it('does not ask the server about a changed session whose pair the list dropped', async () => {
		const { sock, sentIqs } = makeTestSocket(noReply)
		const keys = sock.authState.keys as SignalKeyStoreWithRecordTransaction
		const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')
		const dropped = { pn: '15559999999@s.whatsapp.net', lid: members[0]!.lid }
		await Promise.all([
			sock.learnLIDMappings([dropped, ...members]),
			keys.transactWith({ records: [{ type: 'session', id: '15559999999.0' }] }, async () => {})
		])
		expect(sentIqs).toEqual([])
		expect(migrate).not.toHaveBeenCalled()
	})

	it.each([undefined, 'makeSignalRepository', 'pnsWithSession', 'migrateSession'] as const)(
		'saves new members in one step unless the app replaces what moves sessions (%s)',
		async replaced => {
			const insert = jest.fn(async (): Promise<Set<string> | undefined> => new Set())
			const config: Partial<SocketConfig> =
				replaced === 'makeSignalRepository'
					? { makeSignalRepository: (...args) => makeLibSignalRepository(...args) }
					: {}
			const { sock } = makeTestSocket(phoneReply, config, insert)
			const { signalRepository } = sock
			const { pnsWithSession, migrateSession } = signalRepository
			if (replaced === 'pnsWithSession') signalRepository.pnsWithSession = (...args) => pnsWithSession!(...args)
			if (replaced === 'migrateSession') signalRepository.migrateSession = (...args) => migrateSession(...args)
			await sock.learnLIDMappings(members)
			expect(insert).toHaveBeenCalledTimes(replaced ? 0 : 1)
		}
	)

	it('does not publish a failed list or let a partial write hide the retry', async () => {
		const { sock, keys, data } = makeTestSocket(phoneReply)
		const updates = jest.fn()
		sock.ev.on('lid-mapping.update', updates)
		jest.spyOn(keys, 'set').mockImplementationOnce(async () => {
			data['lid-mapping'] = { '15550000000': '200000000000000' }
			throw new Error('partial save')
		})
		await expect(sock.learnLIDMappings(members)).rejects.toThrow('partial save')
		expect(updates).not.toHaveBeenCalled()
		await sock.learnLIDMappings(members)
		expect(data['lid-mapping']?.['200000000000000_reverse']).toBe('15550000000')
		expect(updates).toHaveBeenCalledTimes(128)
	})

	it('uses custom mapping methods for a whole roster', async () => {
		const { sock } = makeTestSocket(phoneReply)
		const { lidMapping } = sock.signalRepository
		const store = jest.spyOn(lidMapping, 'storeLIDPNMappings').mockResolvedValue()
		sock.signalRepository.pnsWithSession = undefined
		const migrate = jest
			.spyOn(sock.signalRepository, 'migrateSession')
			.mockResolvedValue({ migrated: 0, skipped: 0, total: 0 })
		await sock.learnLIDMappings(members)
		expect(migrate).toHaveBeenCalledTimes(members.length)
		expect(store.mock.calls.map(([pairs]) => pairs)).toEqual([members])
	})

	it('returns the phone results when only the LID query fails', async () => {
		const { sock } = makeTestSocket(iq =>
			getBinaryNodeChild(getBinaryNodeChild(getBinaryNodeChild(iq, 'usync'), 'query'), 'contact')
				? phoneReply(iq)
				: {
						tag: 'iq',
						attrs: { type: 'error', from: S_WHATSAPP_NET, id: iq.attrs.id! },
						content: [{ tag: 'error', attrs: { code: '500', text: 'internal-server-error' } }]
					}
		)
		const other = '20641234567899@lid'
		expect(await sock.onWhatsApp(PAIR.pn, other)).toEqual([{ jid: PAIR.pn, exists: true, lid: PAIR.lid }])
		await expect(sock.onWhatsApp(other)).rejects.toThrow('internal-server-error')
	})

	it('returns the LID when its saved phone number cannot be read', async () => {
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{ tag: 'user', attrs: { jid: PAIR.lid }, content: [{ tag: 'lid', attrs: { val: PAIR.lid } }] }
			])
		)
		jest.spyOn(sock.signalRepository.lidMapping, 'getPNForLID').mockRejectedValue(new Error('store is down'))
		expect(await sock.onWhatsApp(PAIR.lid)).toEqual([{ jid: PAIR.lid, exists: true, lid: PAIR.lid }])
	})

	it('still returns the result when the mapping cannot be saved', async () => {
		const LID = '20641234567897@lid'
		const PN = '595981123462@s.whatsapp.net'
		const { sock } = makeTestSocket(iq =>
			usyncResult(iq.attrs.id!, [
				{
					tag: 'user',
					attrs: { jid: PN },
					content: [
						{ tag: 'contact', attrs: { type: 'in' }, content: '+595981123462' },
						{ tag: 'lid', attrs: { val: LID } }
					]
				}
			])
		)
		const store = jest
			.spyOn(sock.signalRepository.lidMapping, 'storeLIDPNMappings')
			.mockRejectedValue(new Error('store is down'))

		expect(await sock.onWhatsApp(PN)).toEqual([{ jid: PN, exists: true, lid: LID }])
		expect(store).toHaveBeenCalledTimes(1)
	})

	it('stops looking up LIDs while the server asks to back off', async () => {
		const { sock, sentIqs } = makeTestSocket(iq => {
			const reply = usyncResult(iq.attrs.id!, [])
			const usync = getBinaryNodeChild(reply, 'usync')!
			getBinaryNodeChild(usync, 'result')!.content = [
				{
					tag: 'lid',
					attrs: {},
					content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit', backoff: '60' } }]
				}
			]
			return reply
		})
		const { lidMapping } = sock.signalRepository

		expect(await lidMapping.getLIDForPN('595981123466@s.whatsapp.net')).toBeNull()
		expect(await lidMapping.getLIDForPN('595981123467@s.whatsapp.net')).toBeNull()
		expect(sentIqs).toHaveLength(1)

		const now = Date.now()
		jest.spyOn(Date, 'now').mockReturnValue(now + 61_000)
		await lidMapping.getLIDForPN('595981123467@s.whatsapp.net')
		jest.restoreAllMocks()
		expect(sentIqs).toHaveLength(2)
	})

	it('USyncContactProtocol supports optional lid addressing_mode', () => {
		expect(new USyncContactProtocol().getQueryElement()).toEqual({ tag: 'contact', attrs: {} })
		expect(new USyncContactProtocol('lid').getQueryElement()).toEqual({
			tag: 'contact',
			attrs: { addressing_mode: 'lid' }
		})
	})
})
