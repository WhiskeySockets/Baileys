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

describe('updateProfileStatus', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' })
		})
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('updates About via MEX xwa2_update_text_status with 24h default duration', async () => {
		query.mockResolvedValue(makeMexResult({ data: { xwa2_update_text_status: { result: 'SUCCESS' } } }))

		await sock.updateProfileStatus('Listening to music')

		expect(query).toHaveBeenCalledTimes(1)
		const iq = query.mock.calls[0]![0]
		expect(iq.tag).toBe('iq')
		expect(iq.attrs).toEqual({
			id: 'mex-tag-1',
			type: 'get',
			to: S_WHATSAPP_NET,
			xmlns: 'w:mex'
		})

		const queryNode = getBinaryNodeChild(iq, 'query')
		expect(queryNode?.attrs).toEqual({ query_id: '9152604461510864' })
		expect(JSON.parse((queryNode?.content as Buffer).toString('utf-8'))).toEqual({
			variables: {
				input: {
					text: 'Listening to music',
					ephemeral_duration_sec: 86400
				}
			}
		})
	})

	it('clears About with null text and ephemeral_duration_sec 0', async () => {
		query.mockResolvedValue(makeMexResult({ data: { xwa2_update_text_status: { result: 'SUCCESS' } } }))

		await sock.updateProfileStatus('')

		const queryNode = getBinaryNodeChild(query.mock.calls[0]![0], 'query')
		expect(JSON.parse((queryNode?.content as Buffer).toString('utf-8'))).toEqual({
			variables: {
				input: {
					text: null,
					ephemeral_duration_sec: 0
				}
			}
		})
	})

	it('throws Boom when xwa2_update_text_status returns FAILURE or GraphQL errors', async () => {
		query.mockResolvedValueOnce(makeMexResult({ data: { xwa2_update_text_status: { result: 'FAILURE' } } }))
		await expect(sock.updateProfileStatus('Hello')).rejects.toMatchObject({ output: { statusCode: 400 } })

		query.mockResolvedValueOnce(
			makeMexResult({
				errors: [{ message: 'invalid text status', extensions: { error_code: 400 } }]
			})
		)
		await expect(sock.updateProfileStatus('Hello')).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})
