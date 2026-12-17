import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'mex-tag-1',
		sendNode: jest.fn(),
		query,
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null }
		},
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const makeMexResult = (payload: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', from: S_WHATSAPP_NET, id: 'mex-tag-1' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify(payload), 'utf-8') }]
})

const readVariables = (): unknown => {
	const iq = query.mock.calls[0]![0]
	const queryNode = getBinaryNodeChild(iq, 'query')
	return JSON.parse((queryNode?.content as Buffer).toString('utf-8')).variables
}

describe('username MEX mutations', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' })
		})
		query.mockResolvedValue(makeMexResult({ data: { xwa2_username_set: { result: 'SUCCESS' } } }))
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('rejects an empty username instead of removing the current username', async () => {
		await expect(sock.setUsername('')).rejects.toThrow('username is not accepted by WhatsApp')
		expect(query).not.toHaveBeenCalled()
	})

	it('rejects a double-prefixed username instead of sending a different value than validated', async () => {
		await expect(sock.setUsername('@@alice')).rejects.toThrow('username is not accepted by WhatsApp')
		expect(query).not.toHaveBeenCalled()
	})

	it('sends the normalized username for a single-prefixed value', async () => {
		await expect(sock.setUsername('@alice')).resolves.toBe(true)
		expect(readVariables()).toMatchObject({ input: 'alice' })
	})

	it('removes the username only through removeUsername', async () => {
		await expect(sock.removeUsername()).resolves.toBe(true)
		expect(readVariables()).toEqual({})
	})

	it('does not attach the pin value to the validation error', async () => {
		const error = await sock.setUsernamePin('12').catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(Error)
		expect(JSON.stringify(error)).not.toContain('12')
		expect(query).not.toHaveBeenCalled()
	})
})
