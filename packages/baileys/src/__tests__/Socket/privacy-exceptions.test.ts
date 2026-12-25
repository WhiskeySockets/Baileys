import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { LIDMapping, PrivacyExceptions } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const learnLIDMappings = jest.fn<(pairs: LIDMapping[]) => Promise<void>>()
const getLIDsForPNs = jest.fn<(pns: string[]) => Promise<LIDMapping[] | null>>()
const getPNsForLIDs = jest.fn<(lids: string[]) => Promise<LIDMapping[] | null>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const ws = new EventEmitter()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws,
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'tag-1',
		sendNode: jest.fn(),
		query,
		learnLIDMappings,
		signalRepository: {
			lidMapping: { getLIDsForPNs, getPNsForLIDs, getLIDForPN: async () => null, getPNForLID: async () => null }
		},
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const lid = (n: number) => `10000000000000${n}@lid`
const pn = (n: number) => `1234567890${n}@s.whatsapp.net`
const refused = (code: number) => new Boom('refused', { data: code })

const listReply = (list?: BinaryNode, addressingMode = 'lid'): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'privacy', attrs: { addressing_mode: addressingMode }, content: list ? [list] : [] }]
})
const setReply = (attrs: BinaryNode['attrs'], content?: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs, content }] }]
})
const setIq = (privacy: BinaryNode['attrs'], dhash: string, users: BinaryNode['attrs'][]) => ({
	tag: 'iq',
	attrs: { xmlns: 'privacy', to: S_WHATSAPP_NET, type: 'set' },
	content: [
		{
			tag: 'privacy',
			attrs: privacy,
			content: [
				{
					tag: 'category',
					attrs: { name: 'last', value: 'contact_blacklist', dhash },
					content: users.map(attrs => ({ tag: 'user', attrs }))
				}
			]
		}
	]
})

const current: PrivacyExceptions = {
	category: 'last',
	addressingMode: 'lid',
	dhash: 'v1',
	users: [
		{ id: lid(1), lid: lid(1), phoneNumber: pn(1) },
		{ id: lid(2), lid: lid(2), username: 'example.name' }
	]
}

let sock: ReturnType<typeof makeChatsSocket>
beforeEach(() => {
	sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
	learnLIDMappings.mockResolvedValue(undefined)
	getLIDsForPNs.mockResolvedValue(null)
	getPNsForLIDs.mockResolvedValue(null)
})

afterEach(() => {
	for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
	ws.removeAllListeners()
	jest.resetAllMocks()
})

describe('fetchPrivacyExceptions', () => {
	it('reads the list by LID and learns what it names', async () => {
		query.mockResolvedValueOnce(
			listReply({
				tag: 'list',
				attrs: { dhash: 'v1' },
				content: [
					{ tag: 'user', attrs: { jid: lid(1), pn_jid: pn(1) } },
					{ tag: 'user', attrs: { jid: lid(2), username: 'example.name' } },
					{ tag: 'user', attrs: { pn_jid: pn(3) } }
				]
			})
		)

		await expect(sock.fetchPrivacyExceptions('last')).resolves.toEqual({
			...current,
			users: [...current.users, { id: pn(3), phoneNumber: pn(3) }]
		})
		expect(query.mock.calls).toEqual([
			[
				{
					tag: 'iq',
					attrs: { xmlns: 'privacy', to: S_WHATSAPP_NET, type: 'get' },
					content: [
						{
							tag: 'privacy',
							attrs: { addressing_mode: 'lid' },
							content: [{ tag: 'list', attrs: { name: 'last', value: 'contact_blacklist' } }]
						}
					]
				}
			]
		])
		expect(learnLIDMappings).toHaveBeenCalledWith([{ lid: lid(1), pn: pn(1) }])
		expect(sock.getKnownUsername(lid(2))).toBe('example.name')
	})

	it('returns an empty list without a version when none was ever set', async () => {
		query.mockResolvedValueOnce(listReply())

		await expect(sock.fetchPrivacyExceptions('groupadd')).resolves.toEqual({
			category: 'groupadd',
			addressingMode: 'lid',
			users: []
		})
	})

	it('asks by phone number when WhatsApp refuses the LID form', async () => {
		query.mockRejectedValueOnce(refused(400))
		query.mockResolvedValueOnce(
			listReply(
				{ tag: 'list', attrs: { dhash: 'v2' }, content: [{ tag: 'user', attrs: { jid: pn(1), lid: lid(1) } }] },
				'pn'
			)
		)

		await expect(sock.fetchPrivacyExceptions('last')).resolves.toEqual({
			category: 'last',
			addressingMode: 'pn',
			dhash: 'v2',
			users: [{ id: lid(1), lid: lid(1), phoneNumber: pn(1) }]
		})
		expect((query.mock.calls[1]![0].content as BinaryNode[])[0]!.attrs).toEqual({})
	})

	it.each([
		['a rate limit', refused(429)],
		['a closed connection', new Boom('Connection Closed', { statusCode: 428 })]
	])('does not ask again after %s', async (_, err) => {
		query.mockRejectedValue(err)

		await expect(sock.fetchPrivacyExceptions('last')).rejects.toBe(err)
		expect(query).toHaveBeenCalledTimes(1)
	})
})

describe('updatePrivacyExceptions', () => {
	it('sends only the changes, with the version they apply to', async () => {
		getLIDsForPNs.mockResolvedValue([{ pn: pn(4), lid: lid(4) }])
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))

		const next = await sock.updatePrivacyExceptions(current, { add: [pn(4)], remove: [lid(1)] })

		expect(query.mock.calls).toEqual([
			[
				setIq({ addressing_mode: 'lid' }, 'v1', [
					{ action: 'add', jid: lid(4), pn_jid: pn(4) },
					{ action: 'remove', jid: lid(1), pn_jid: pn(1) }
				])
			]
		])
		expect(next).toEqual({
			...current,
			dhash: 'v2',
			users: [current.users[1], { id: lid(4), lid: lid(4), phoneNumber: pn(4) }]
		})
	})

	it('uses the new number of someone on the list whose number changed', async () => {
		getPNsForLIDs.mockImplementation(async lids => (lids.includes(lid(1)) ? [{ pn: pn(9), lid: lid(1) }] : null))
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))

		// the second person has no known number, so everyone is named by phone number where there is one
		await sock.updatePrivacyExceptions(current, { remove: [lid(1), lid(2)] })

		expect(query.mock.calls).toEqual([
			[
				setIq({}, 'v1', [
					{ action: 'remove', jid: pn(9) },
					{ action: 'remove', jid: lid(2) }
				])
			]
		])
	})

	it('tells apart someone whose number changed and the person who has the old number now', async () => {
		getLIDsForPNs.mockResolvedValue([{ pn: pn(1), lid: lid(4) }])
		getPNsForLIDs.mockResolvedValue([
			{ pn: pn(9), lid: lid(1) },
			{ pn: pn(1), lid: lid(4) }
		])
		query.mockResolvedValue(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))

		await sock.updatePrivacyExceptions(current, { add: [pn(1)], remove: [lid(1)] })
		const { users } = await sock.updatePrivacyExceptions(current, { add: [pn(1)] })

		expect(query.mock.calls[0]).toEqual([
			setIq({ addressing_mode: 'lid' }, 'v1', [
				{ action: 'add', jid: lid(4), pn_jid: pn(1) },
				{ action: 'remove', jid: lid(1), pn_jid: pn(9) }
			])
		])
		expect(users).toEqual([...current.users, { id: lid(4), lid: lid(4), phoneNumber: pn(1) }])
	})

	it('sends "none" for a list that was never set, and adds a person given twice once', async () => {
		getLIDsForPNs.mockResolvedValue([{ pn: pn(4), lid: lid(4) }])
		getPNsForLIDs.mockResolvedValue([{ pn: pn(4), lid: lid(4) }])
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v1' }))

		await sock.updatePrivacyExceptions({ category: 'last', addressingMode: 'lid', users: [] }, { add: [pn(4), lid(4)] })

		expect(query.mock.calls).toEqual([
			[setIq({ addressing_mode: 'lid' }, 'none', [{ action: 'add', jid: lid(4), pn_jid: pn(4) }])]
		])
	})

	it('uses the older form when an address is missing', async () => {
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))

		await sock.updatePrivacyExceptions(current, { add: [pn(5)], remove: [lid(1), lid(2)] })

		expect(query.mock.calls).toEqual([
			[
				setIq({}, 'v1', [
					{ action: 'add', jid: pn(5) },
					{ action: 'remove', jid: pn(1) },
					{ action: 'remove', jid: lid(2) }
				])
			]
		])
	})

	it('keeps what it knows about someone who is added again', async () => {
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))

		const { users } = await sock.updatePrivacyExceptions(current, { add: [lid(2)] })

		expect(users).toEqual(current.users)
	})

	it.each([
		['the category', () => query.mockResolvedValueOnce(errorCategory(409))],
		['the whole request', () => query.mockRejectedValueOnce(refused(409))]
	])('throws 409 when another device changed the list, reported on %s', async (_, answer) => {
		answer()

		await expect(sock.updatePrivacyExceptions(current, { remove: [lid(1)] })).rejects.toMatchObject({
			output: { statusCode: 409 }
		})
		expect(query).toHaveBeenCalledTimes(1)
	})

	it("passes on WhatsApp's other errors", async () => {
		query.mockResolvedValueOnce(errorCategory(406))

		await expect(sock.updatePrivacyExceptions(current, { remove: [lid(1)] })).rejects.toMatchObject({
			message: 'refused',
			output: { statusCode: 406 }
		})
	})

	it('sends nothing for a group, or for someone both added and removed', async () => {
		const badRequest = { output: { statusCode: 400 } }

		await expect(sock.updatePrivacyExceptions(current, { add: ['1-2@g.us'] })).rejects.toMatchObject(badRequest)
		await expect(sock.updatePrivacyExceptions(current, { add: [pn(1)], remove: [lid(1)] })).rejects.toMatchObject(
			badRequest
		)
		expect(query).not.toHaveBeenCalled()
	})
})

const errorCategory = (code: number) =>
	setReply({ name: 'last', value: 'error' }, [{ tag: 'error', attrs: { code: String(code), text: 'refused' } }])

describe('cached privacy settings', () => {
	const settings = (value: string): BinaryNode => ({
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'last', value } }] }]
	})

	it('keeps up with the change it made', async () => {
		query.mockResolvedValueOnce(settings('all'))
		await sock.fetchPrivacySettings()
		query.mockResolvedValueOnce(setReply({ name: 'last', value: 'contact_blacklist', dhash: 'v2' }))
		await sock.updatePrivacyExceptions(current, { remove: [lid(1)] })

		await expect(sock.fetchPrivacySettings()).resolves.toEqual({ last: 'contact_blacklist' })
		expect(query).toHaveBeenCalledTimes(2)
	})

	it('is read again after another device changed a setting, but not before it is needed', async () => {
		query.mockResolvedValueOnce(settings('all'))
		await sock.fetchPrivacySettings()

		ws.emit('CB:notification,type:account_sync,privacy', { tag: 'notification', attrs: {} })
		expect(query).toHaveBeenCalledTimes(1)

		query.mockResolvedValueOnce(settings('none'))
		await expect(sock.fetchPrivacySettings()).resolves.toEqual({ last: 'none' })
	})

	it('does not keep an answer that a change overtook', async () => {
		let answer: (node: BinaryNode) => void = () => {}

		query.mockReturnValueOnce(new Promise(resolve => (answer = resolve)))
		const early = sock.fetchPrivacySettings()
		ws.emit('CB:notification,type:account_sync,privacy', { tag: 'notification', attrs: {} })
		answer(settings('all'))
		await early

		query.mockResolvedValueOnce(settings('none'))
		await expect(sock.fetchPrivacySettings()).resolves.toEqual({ last: 'none' })
	})
})
