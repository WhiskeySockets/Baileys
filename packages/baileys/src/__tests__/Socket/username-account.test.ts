import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { UsernameErrorCode } from '../../Types'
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

const mexError = (code: number) => makeMexResult({ errors: [{ message: 'error', extensions: { error_code: code } }] })

const sentQuery = (call: number) => {
	const queryNode = getBinaryNodeChild(query.mock.calls[call]![0], 'query')
	return {
		queryId: queryNode?.attrs.query_id,
		variables: JSON.parse((queryNode?.content as Buffer).toString('utf-8')).variables
	}
}

describe('username account management', () => {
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

	it('getUsername reads username, state and key', async () => {
		query.mockResolvedValue(
			makeMexResult({
				data: { xwa2_username_get: { username_info: { username: 'john', state: 'ACTIVE', pin: '1234' } } }
			})
		)

		await expect(sock.getUsername()).resolves.toEqual({ username: 'john', state: 'ACTIVE', key: '1234' })
		expect(sentQuery(0)).toEqual({ queryId: '25347099718279209', variables: {} })
	})

	it('getUsername returns nulls when WhatsApp answers 404', async () => {
		query.mockResolvedValue(mexError(404))

		await expect(sock.getUsername()).resolves.toEqual({ username: null, state: null, key: null })
	})

	it('setUsername sends the username with reserved state, session id and source', async () => {
		query
			.mockResolvedValueOnce(makeMexResult({ data: { xwa2_username_check: { result: 'SUCCESS' } } }))
			.mockResolvedValueOnce(
				makeMexResult({ data: { xwa2_username_get: { username_info: { username: 'john', state: 'RESERVED' } } } })
			)
			.mockResolvedValueOnce(makeMexResult({ data: { xwa2_username_set: { result: 'SUCCESS' } } }))

		await sock.checkUsernameAvailability('jane.doe')
		await sock.setUsername('@jane.doe')

		const check = sentQuery(0)
		const set = sentQuery(2)
		expect(set.queryId).toBe('25757341163897635')
		expect(set.variables).toEqual({
			input: 'jane.doe',
			reserved: true,
			session_id: check.variables.session_id,
			source: 'USER_INPUT'
		})
		expect(typeof check.variables.session_id).toBe('string')
	})

	it('a read that starts before setUsername cannot overwrite the new username', async () => {
		const updates: (string | undefined)[] = []
		sock.ev.on('creds.update', ({ me }) => updates.push(me?.username))
		let answerRead!: () => void
		query
			.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						answerRead = () =>
							resolve(
								makeMexResult({
									data: { xwa2_username_get: { username_info: { username: 'old', state: 'ACTIVE' } } }
								})
							)
					})
			)
			.mockResolvedValueOnce(
				makeMexResult({ data: { xwa2_username_get: { username_info: { username: 'old', state: 'ACTIVE' } } } })
			)
			.mockResolvedValueOnce(makeMexResult({ data: { xwa2_username_set: { result: 'SUCCESS' } } }))

		const read = sock.getUsername()
		const set = sock.setUsername('new.name')
		await new Promise(resolve => setImmediate(resolve))
		answerRead()
		await Promise.all([read, set])

		expect(updates.at(-1)).toBe('new.name')
	})

	it('setUsername rejects an invalid username without sending anything', async () => {
		await expect(sock.setUsername('my.whatsapp')).rejects.toMatchObject({
			output: { statusCode: 400 },
			data: { error: 'INVALID_WORD' }
		})
		expect(query).not.toHaveBeenCalled()
	})

	it('setUsername surfaces the WhatsApp error code as the Boom status', async () => {
		query.mockResolvedValueOnce(mexError(404)).mockResolvedValueOnce(mexError(UsernameErrorCode.NOT_AVAILABLE))

		await expect(sock.setUsername('taken_name')).rejects.toMatchObject({
			output: { statusCode: UsernameErrorCode.NOT_AVAILABLE }
		})
	})

	it('removeUsername sends empty variables', async () => {
		query.mockResolvedValue(makeMexResult({ data: { xwa2_username_set: { result: 'SUCCESS' } } }))

		await sock.removeUsername()

		expect(sentQuery(0)).toEqual({ queryId: '25757341163897635', variables: {} })
	})

	it('checkUsernameAvailability returns availability and suggestions', async () => {
		query.mockResolvedValue(
			makeMexResult({ data: { xwa2_username_check: { result: 'FAILURE', suggestions: ['john_1', 'john.2'] } } })
		)

		await expect(sock.checkUsernameAvailability('john')).resolves.toEqual({
			available: false,
			suggestions: ['john_1', 'john.2']
		})
		expect(sentQuery(0)).toMatchObject({
			queryId: '26122779627399568',
			variables: { input: 'john', source: 'USER_INPUT' }
		})
	})

	it('setUsernameKey sends the pin and removeUsernameKey sends empty variables', async () => {
		query.mockResolvedValue(makeMexResult({ data: { xwa2_username_pin_set: { result: 'SUCCESS' } } }))

		await sock.setUsernameKey('AB12CD')
		await sock.removeUsernameKey()

		expect(sentQuery(0)).toEqual({ queryId: '9749436995157074', variables: { pin: 'AB12CD' } })
		expect(sentQuery(1)).toEqual({ queryId: '9749436995157074', variables: {} })
	})

	it('setUsernameKey rejects a malformed key', async () => {
		await expect(sock.setUsernameKey('12345')).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(query).not.toHaveBeenCalled()
	})
})
