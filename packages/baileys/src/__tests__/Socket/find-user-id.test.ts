import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { SignalKeyStoreWithTransaction } from '../../Types'

const getLIDForPN = jest.fn<(pn: string) => Promise<string | null>>()
const getPNForLID = jest.fn<(lid: string) => Promise<string | null>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn }),
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'tag-1',
		sendNode: jest.fn(),
		query: jest.fn(),
		signalRepository: { lidMapping: { getLIDForPN, getPNForLID } },
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')
const { LIDMappingStore } = await import('../../Signal/lid-mapping')

const PN = '22222222222@s.whatsapp.net'
const LID = '100000000000001@lid'

describe('findUserId', () => {
	const sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })

	beforeEach(() => {
		getLIDForPN.mockReset()
		getPNForLID.mockReset()
	})

	it('resolves a phone number JID to its LID', async () => {
		getLIDForPN.mockResolvedValueOnce(LID)

		await expect(sock.findUserId(PN)).resolves.toEqual({ lid: LID, phoneNumber: PN })
		expect(getLIDForPN).toHaveBeenCalledWith(PN)
		expect(getPNForLID).not.toHaveBeenCalled()
	})

	it('leaves the LID undefined when the phone number is not mapped yet', async () => {
		getLIDForPN.mockResolvedValueOnce(null)

		await expect(sock.findUserId(PN)).resolves.toEqual({ lid: undefined, phoneNumber: PN })
	})

	it('resolves a LID to its phone number JID', async () => {
		getPNForLID.mockResolvedValueOnce(PN)

		await expect(sock.findUserId(LID)).resolves.toEqual({ lid: LID, phoneNumber: PN })
		expect(getPNForLID).toHaveBeenCalledWith(LID)
		expect(getLIDForPN).not.toHaveBeenCalled()
	})

	it('leaves the phone number undefined when the LID is not mapped yet', async () => {
		getPNForLID.mockResolvedValueOnce(null)

		await expect(sock.findUserId(LID)).resolves.toEqual({ lid: LID, phoneNumber: undefined })
	})

	it('normalizes device suffixes before looking the user up', async () => {
		getLIDForPN.mockResolvedValueOnce('100000000000001:3@lid')

		await expect(sock.findUserId('22222222222:4@s.whatsapp.net')).resolves.toEqual({
			lid: LID,
			phoneNumber: PN
		})
		expect(getLIDForPN).toHaveBeenCalledWith(PN)
	})

	it('accepts the hosted variants', async () => {
		getLIDForPN.mockResolvedValueOnce('100000000000001@hosted.lid')
		getPNForLID.mockResolvedValueOnce('22222222222@hosted')

		await expect(sock.findUserId('22222222222@hosted')).resolves.toEqual({
			lid: '100000000000001@hosted.lid',
			phoneNumber: '22222222222@hosted'
		})
		await expect(sock.findUserId('100000000000001@hosted.lid')).resolves.toEqual({
			lid: '100000000000001@hosted.lid',
			phoneNumber: '22222222222@hosted'
		})
	})

	it('resolves a hosted LID through the real mapping store', async () => {
		// the mocked lidMapping above bypasses the store guard, so delegate to a real
		// store holding the reverse mapping and keep the hosted identity on both sides
		const store = new LIDMappingStore(
			{
				get: async () => ({ '100000000000001_reverse': '22222222222' }),
				set: async () => {},
				transaction: async (work: () => Promise<unknown>) => work()
			} as unknown as SignalKeyStoreWithTransaction,
			P({ level: 'silent' })
		)
		getPNForLID.mockImplementation(lid => store.getPNForLID(lid))

		await expect(sock.findUserId('100000000000001@hosted.lid')).resolves.toEqual({
			lid: '100000000000001@hosted.lid',
			phoneNumber: '22222222222@hosted'
		})
	})

	it.each(['120363000000000001@g.us', '1234567890@newsletter', 'status@broadcast', 'not-a-jid', ''])(
		'rejects the non-user JID %s with a 400',
		async jid => {
			await expect(sock.findUserId(jid)).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(getLIDForPN).not.toHaveBeenCalled()
			expect(getPNForLID).not.toHaveBeenCalled()
		}
	)
})
