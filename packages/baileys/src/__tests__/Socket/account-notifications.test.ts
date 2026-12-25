import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AccountNotice, BaileysEvent, SocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode, jidNormalizedUser, S_WHATSAPP_NET } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []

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
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
				})
				.catch(() => {})
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			for (const frame of nextFrames.splice(0)) onFrame(frame)
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeAddressChangeFilter } = await import('../../Utils/account-notifications')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const OLD_PN = '12345678901@s.whatsapp.net'
const NEW_PN = '12345678902@s.whatsapp.net'
const OLD_LID = '200000000000001@lid'
const NEW_LID = '200000000000002@lid'

const WATCHED = [
	'contacts.number-change',
	'contacts.lid-change',
	'contacts.sync-request',
	'contacts.update',
	'account.notice',
	'messages.upsert'
] satisfies BaileysEvent[]

const setup = async (config: Partial<SocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...config
	})
	const events: [BaileysEvent, unknown][] = []
	for (const event of WATCHED) sock.ev.on(event, data => events.push([event, data]))

	const receive = async (...nodes: BinaryNode[]) => {
		const acks = () => sent.filter(({ tag }) => tag === 'ack').length
		const expectedAcks = acks() + nodes.filter(({ tag }) => tag === 'notification').length
		nextFrames = nodes
		sock.ws.emit('message', Buffer.alloc(0))
		// a notification is acked once it is handled, which takes longer than a fixed time on a busy machine
		for (const deadline = Date.now() + 4000; acks() < expectedAcks && Date.now() < deadline; ) await settle(5)
		await settle(20)
		sock.ev.flush()
		await settle(10)
	}

	return {
		sock,
		events,
		receive,
		timer: () => sock.authState.creds.accountSettings.defaultDisappearingMode,
		/** answers the last timer request the way the server does */
		answerTimer: async (attrs: BinaryNode['attrs'], type = 'result') => {
			const { id } = timerRequests().at(-1)!.attrs
			const tag = type === 'error' ? 'error' : 'disappearing_mode'
			await receive({ tag: 'iq', attrs: { id: id!, type, from: S_WHATSAPP_NET }, content: [{ tag, attrs }] })
		},
		teardown: async () => {
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const timerRequests = () => sent.filter(({ tag, attrs }) => tag === 'iq' && attrs.xmlns === 'disappearing_mode')

let notifications = 0
const notification = (type: string, ...content: BinaryNode[]): BinaryNode => ({
	tag: 'notification',
	attrs: { id: `n-${++notifications}`, from: S_WHATSAPP_NET, type, t: '1700000000' },
	content
})
/** the same notification, sent some seconds later */
const later = (seconds: number, node: BinaryNode): BinaryNode => ({
	...node,
	attrs: { ...node.attrs, t: `${1700000000 + seconds}` }
})
const accountSync = (tag: string, attrs: BinaryNode['attrs'], content?: BinaryNode[]) =>
	notification('account_sync', { tag, attrs, content })
const mex = (opName: string, data: unknown) =>
	notification('mex', {
		tag: 'update',
		attrs: { op_name: opName },
		content: Buffer.from(JSON.stringify({ data }))
	})

let client: Awaited<ReturnType<typeof setup>>
/** the saved phone number of a LID, or an empty string */
const storedPn = async (lid: string) =>
	jidNormalizedUser((await client.sock.signalRepository.lidMapping.getPNForLID(lid)) ?? undefined)
beforeEach(async () => {
	client = await setup()
})
afterEach(async () => {
	await client.teardown()
})

describe('contacts notification', () => {
	const modify = (attrs: BinaryNode['attrs']) => notification('contacts', { tag: 'modify', attrs })
	const numberChange = modify({ old: OLD_PN, new: NEW_PN, old_lid: OLD_LID, new_lid: NEW_LID })

	it('reports a number change once and stores both pairs', async () => {
		await client.receive(numberChange)
		await client.receive(numberChange)

		expect(client.events).toEqual([
			[
				'contacts.number-change',
				{ oldJid: OLD_PN, newJid: NEW_PN, oldLid: OLD_LID, newLid: NEW_LID, timestamp: 1700000000 }
			]
		])
		await expect(storedPn(OLD_LID)).resolves.toBe(OLD_PN)
		await expect(storedPn(NEW_LID)).resolves.toBe(NEW_PN)
		expect(sent.filter(({ tag }) => tag === 'ack')).toHaveLength(2)
	})

	it('moves a LID that stayed the same to the new number', async () => {
		await client.receive(modify({ old: OLD_PN, new: NEW_PN, old_lid: OLD_LID, new_lid: OLD_LID }))

		await expect(storedPn(OLD_LID)).resolves.toBe(NEW_PN)
		expect(client.events).toHaveLength(1)
	})

	it('stores nothing without both LIDs', async () => {
		await client.receive(modify({ old: OLD_PN, new: NEW_PN, new_lid: NEW_LID }))

		expect(client.events).toEqual([
			['contacts.number-change', { oldJid: OLD_PN, newJid: NEW_PN, newLid: NEW_LID, timestamp: 1700000000 }]
		])
		await expect(storedPn(NEW_LID)).resolves.toBe('')
	})

	it('reports a change back to the old number', async () => {
		await client.receive(modify({ old: OLD_PN, new: NEW_PN }))
		await client.receive(later(1, modify({ old: NEW_PN, new: OLD_PN })))
		await client.receive(later(2, modify({ old: OLD_PN, new: NEW_PN })))

		expect(client.events).toHaveLength(3)
	})

	it('ignores an old change that arrives again after a newer one', async () => {
		const thirdPn = '12345678903@s.whatsapp.net'
		const first = modify({ old: OLD_PN, new: NEW_PN, old_lid: OLD_LID, new_lid: OLD_LID })
		const second = later(1, modify({ old: NEW_PN, new: thirdPn, old_lid: OLD_LID, new_lid: OLD_LID }))
		await client.receive(first)
		await client.receive(second)
		await client.receive(first)

		await expect(storedPn(OLD_LID)).resolves.toBe(thirdPn)
		expect(client.events.map(([, change]) => change)).toMatchObject([{ newJid: NEW_PN }, { newJid: thirdPn }])
	})

	it('ignores both of two opposite changes in the same second when they arrive again', async () => {
		const there = modify({ old: OLD_PN, new: NEW_PN })
		const back = modify({ old: NEW_PN, new: OLD_PN })
		await client.receive(there, back, there, back)

		expect(client.events).toHaveLength(2)
	})

	it('still ignores an old change after many changes of other people', () => {
		const accept = makeAddressChangeFilter()
		accept(OLD_PN, NEW_PN, 5)?.()
		for (let i = 0; i < 3000; i++) accept(`${i}@old`, `${i}@new`, 6)?.()

		expect(accept(NEW_PN, OLD_PN, 4)).toBeFalsy()
	})

	it('stores the pairs of a number change also when the first write fails', async () => {
		const store = jest.spyOn(client.sock.signalRepository.lidMapping, 'storeLIDPNMappings')
		store.mockRejectedValueOnce(new Error('disk full'))
		await client.receive(numberChange)

		expect(client.events).toHaveLength(1)
		await expect(storedPn(NEW_LID)).resolves.toBe(NEW_PN)
	})

	it('stores the pairs with the next copy of a number change that could not be stored', async () => {
		const store = jest.spyOn(client.sock.signalRepository.lidMapping, 'storeLIDPNMappings')
		store.mockRejectedValue(new Error('disk full'))
		await client.receive(numberChange)
		await expect(storedPn(NEW_LID)).resolves.toBe('')

		store.mockRestore()
		await client.receive(numberChange)
		await expect(storedPn(NEW_LID)).resolves.toBe(NEW_PN)
	})

	it('keeps the order of each person apart', async () => {
		await client.receive(later(9, modify({ old: OLD_PN, new: NEW_PN })))
		await client.receive(modify({ old: '12345678908@s.whatsapp.net', new: '12345678909@s.whatsapp.net' }))

		expect(client.events).toHaveLength(2)
	})

	it('reports nothing for a malformed change, but acks it', async () => {
		await client.receive(modify({ old: OLD_PN }), modify({ old: OLD_LID, new: NEW_LID }))

		expect(client.events).toEqual([])
		expect(sent.filter(({ tag }) => tag === 'ack')).toHaveLength(2)
	})

	it('marks the picture of an updated contact as changed, and does not look a hash up', async () => {
		await client.receive(
			notification('contacts', { tag: 'update', attrs: { jid: OLD_LID } }),
			notification('contacts', { tag: 'update', attrs: { hash: 'RdSV' } })
		)

		expect(client.events).toEqual([['contacts.update', [{ id: OLD_LID, imgUrl: 'changed' }]]])
		expect(sent.filter(({ tag }) => tag !== 'ack')).toEqual([])
	})

	it('passes on a request to look the contacts up again', async () => {
		await client.receive(
			notification('contacts', { tag: 'sync', attrs: { after: '1700000100' } }),
			notification('contacts', { tag: 'sync', attrs: {} })
		)

		expect(client.events).toEqual([
			['contacts.sync-request', { after: 1700000100 }],
			['contacts.sync-request', {}]
		])
	})

	it.each([OLD_LID, NEW_LID])('ignores a number change of the ignored LID %s', async ignored => {
		await client.teardown()
		client = await setup({ shouldIgnoreJid: jid => jid === ignored })

		await client.receive(numberChange)

		expect(client.events).toEqual([])
		await expect(storedPn(NEW_LID)).resolves.toBe('')
	})

	it('respects shouldIgnoreJid', async () => {
		await client.teardown()
		client = await setup({ shouldIgnoreJid: jid => jid === NEW_PN || jid === OLD_LID })

		await client.receive(numberChange, notification('contacts', { tag: 'update', attrs: { jid: OLD_LID } }))

		expect(client.events).toEqual([])
	})
})

describe('LID change notification', () => {
	const lidChange = (old: unknown, next: unknown) =>
		mex('LidChangeNotification', { xwa2_notify_lid_change: { old, new: next } })

	it('reports it once and assumes nothing about the phone number', async () => {
		await client.sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: OLD_LID, pn: OLD_PN }])

		await client.receive(lidChange(OLD_LID, NEW_LID))
		await client.receive(lidChange(OLD_LID, NEW_LID))

		expect(client.events).toEqual([['contacts.lid-change', { oldLid: OLD_LID, newLid: NEW_LID }]])
		await expect(storedPn(NEW_LID)).resolves.toBe('')
		await expect(storedPn(OLD_LID)).resolves.toBe(OLD_PN)
	})

	it('ignores an old change that arrives again after a newer one', async () => {
		const first = lidChange(OLD_LID, NEW_LID)
		await client.receive(first)
		await client.receive(later(1, lidChange(NEW_LID, OLD_LID)))
		await client.receive(first)

		expect(client.events.map(([, change]) => change)).toEqual([
			{ oldLid: OLD_LID, newLid: NEW_LID },
			{ oldLid: NEW_LID, newLid: OLD_LID }
		])
	})

	it('ignores anything but two different LIDs', async () => {
		await client.receive(
			lidChange(OLD_PN, NEW_LID),
			lidChange(OLD_LID, null),
			lidChange(OLD_LID, OLD_LID),
			mex('LidChangeNotification', { xwa2_notify_lid_change: null })
		)

		expect(client.events).toEqual([])
	})
})

describe('default disappearing mode', () => {
	const mode = (attrs: BinaryNode['attrs']) => accountSync('disappearing_mode', attrs)

	it('saves a timer that comes with the notification, also when it is off', async () => {
		await client.receive(mode({ duration: '604800', t: '1700000000' }))
		expect(client.timer()).toEqual({ ephemeralExpiration: 604800, ephemeralSettingTimestamp: 1700000000 })

		await client.receive(mode({ duration: '0', t: '1700000001' }))
		expect(client.timer()).toEqual({ ephemeralExpiration: 0, ephemeralSettingTimestamp: 1700000001 })
		expect(timerRequests()).toEqual([])
	})

	it('keeps a newer timer', async () => {
		await client.receive(mode({ duration: '604800', t: '1700000005' }), mode({ duration: '0', t: '1700000001' }))

		expect(client.timer()).toEqual({ ephemeralExpiration: 604800, ephemeralSettingTimestamp: 1700000005 })
	})

	it('asks for the timer when the notification only says that it changed', async () => {
		await client.receive(mode({ action: 'modify' }))

		expect(timerRequests()).toEqual([
			{
				tag: 'iq',
				attrs: { id: expect.any(String), xmlns: 'disappearing_mode', to: S_WHATSAPP_NET, type: 'get' }
			}
		])
		// the ack does not wait for the answer
		expect(sent.filter(({ tag }) => tag === 'ack')).toHaveLength(1)
		expect(client.timer()).toBeUndefined()

		await client.answerTimer({ duration: '86400', t: '1700000002' })
		expect(client.timer()).toEqual({ ephemeralExpiration: 86400, ephemeralSettingTimestamp: 1700000002 })
	})

	it.each([
		['an error', { code: '500', text: 'internal' }, 'error'],
		['an answer without a timer', {}, 'result']
	])('keeps the last timer after %s', async (_, attrs, type) => {
		await client.receive(mode({ duration: '604800', t: '1700000000' }))
		await client.receive(mode({ action: 'modify' }))
		await client.answerTimer(attrs, type)

		expect(client.timer()).toEqual({ ephemeralExpiration: 604800, ephemeralSettingTimestamp: 1700000000 })
	})

	it('asks for nothing when another action comes without a timer', async () => {
		await client.receive(mode({}), mode({ action: 'other' }))

		expect(timerRequests()).toEqual([])
	})

	it('stays when another setting of the account changes', async () => {
		await client.receive(mode({ duration: '604800', t: '1700000000' }))
		client.sock.ev.emit('creds.update', { accountSettings: { unarchiveChats: true } })

		expect(client.sock.authState.creds.accountSettings).toEqual({
			unarchiveChats: true,
			defaultDisappearingMode: { ephemeralExpiration: 604800, ephemeralSettingTimestamp: 1700000000 }
		})
	})

	it('can be read, and reports a malformed answer', async () => {
		const read = client.sock.fetchDefaultDisappearingMode()
		await settle(20)
		await client.answerTimer({ duration: '0', t: '0' })
		await expect(read).resolves.toEqual({ duration: 0, timestamp: 0 })

		const malformed = client.sock.fetchDefaultDisappearingMode()
		const failure = expect(malformed).rejects.toMatchObject({ output: { statusCode: 502 } })
		await settle(20)
		await client.answerTimer({ duration: 'soon', t: '1' })
		await failure
	})
})

describe('account notices', () => {
	it('reports the state of notices and never answers them', async () => {
		await client.receive(
			accountSync('notice', { id: '20230901', stage: '5', version: '2', t: '1700000003' }),
			accountSync('notice', { id: '20230902', stage: '105', t: '1700000004' }),
			accountSync('tos', {}, [
				{ tag: 'notice', attrs: { id: '1' } },
				{ tag: 'notice', attrs: { id: '2', state: 'false' } }
			]),
			accountSync('notice', { stage: '5' })
		)

		const expected: AccountNotice[][] = [
			[{ id: '20230901', stage: 5, accepted: true, version: '2', timestamp: 1700000003 }],
			[{ id: '20230902', stage: 105, accepted: false, timestamp: 1700000004 }],
			[
				{ id: '1', accepted: true },
				{ id: '2', accepted: false }
			]
		]
		expect(client.events).toEqual(expected.map(notices => ['account.notice', notices]))
		expect(sent.filter(({ tag }) => tag !== 'ack')).toEqual([])
	})

	it('lists the notices that apply to the account', async () => {
		const read = client.sock.fetchAccountDisclosures()
		await settle(20)
		const request = sent.find(({ attrs }) => attrs.xmlns === 'tos')!
		expect(request).toEqual({
			tag: 'iq',
			attrs: { id: expect.any(String), xmlns: 'tos', to: S_WHATSAPP_NET, type: 'get' },
			content: [{ tag: 'get_user_disclosures', attrs: { t: expect.stringMatching(/^\d{10}$/) } }]
		})
		await client.receive({
			tag: 'iq',
			attrs: { id: request.attrs.id!, type: 'result', from: S_WHATSAPP_NET },
			content: [
				{ tag: 'notice', attrs: { id: '7', t: '1700000000', version: '1', type: 'blocking', stage: '105' } },
				{ tag: 'notice', attrs: { id: '8' } }
			]
		})

		await expect(read).resolves.toEqual([
			{ id: '7', timestamp: 1700000000, version: '1', type: 'blocking', stage: 105 },
			{ id: '8' }
		])
	})
})

describe('new chat limit', () => {
	it('asks for the limit of new chats, apart from the limit of messages', async () => {
		const read = client.sock.fetchNewChatThreadCap()
		await settle(20)
		const request = sent.find(({ attrs }) => attrs.xmlns === 'w:mex')!
		const [queryNode] = request.content as BinaryNode[]
		expect(queryNode!.attrs).toEqual({ query_id: '27910975521856601' })
		expect(JSON.parse(Buffer.from(queryNode!.content as Uint8Array).toString())).toEqual({
			variables: { input: { type: 'INDIVIDUAL_NEW_CHAT_THREAD' } }
		})

		const cap = { total_quota: 10, used_quota: 3, subscription_status: { status: 'ACTIVE', name: 'EXAMPLE' } }
		await client.receive({
			tag: 'iq',
			attrs: { id: request.attrs.id!, type: 'result', from: S_WHATSAPP_NET },
			content: [
				{
					tag: 'result',
					attrs: {},
					content: Buffer.from(JSON.stringify({ data: { xwa2_message_capping_info: cap } }))
				}
			]
		})
		await expect(read).resolves.toEqual(cap)
	})

	it('leaves out what WhatsApp has no value for', async () => {
		const read = client.sock.fetchNewChatThreadCap()
		await settle(20)
		const { id } = sent.find(({ attrs }) => attrs.xmlns === 'w:mex')!.attrs
		const cap = { total_quota: 10, used_quota: null, cycle_end_timestamp: null }
		await client.receive({
			tag: 'iq',
			attrs: { id: id!, type: 'result', from: S_WHATSAPP_NET },
			content: [
				{
					tag: 'result',
					attrs: {},
					content: Buffer.from(JSON.stringify({ data: { xwa2_message_capping_info: cap } }))
				}
			]
		})
		await expect(read).resolves.toStrictEqual({ total_quota: 10 })
	})

	it('reports an empty answer as an error', async () => {
		const read = client.sock.fetchNewChatThreadCap()
		const failure = expect(read).rejects.toMatchObject({ output: { statusCode: 502 } })
		await settle(20)
		const { id } = sent.find(({ attrs }) => attrs.xmlns === 'w:mex')!.attrs
		const content = Buffer.from(JSON.stringify({ data: { xwa2_message_capping_info: null } }))
		await client.receive({
			tag: 'iq',
			attrs: { id: id!, type: 'result', from: S_WHATSAPP_NET },
			content: [{ tag: 'result', attrs: {}, content }]
		})
		await failure
	})
})
