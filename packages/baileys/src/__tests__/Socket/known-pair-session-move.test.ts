import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

let sent: BinaryNode[] = []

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
		if (typeof data === 'string') cb?.()
		else
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					cb?.()
				})
				.catch(error => cb?.(error))
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { unixTimestampSeconds } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const PN = '15550000002'
const LID = '200000000000001'
const GROUP = '120363000000000000@g.us'

/** a stored session as 7.3.0 writes it, reduced to what tells that it is open */
const openSession = () => ({
	_sessions: { base: { registrationId: 1, currentRatchet: {}, indexInfo: { closed: -1 } } },
	version: 'v1'
})

/** every way a contact with a phone number and a LID can be the sender of a message */
const senders: [string, string, Record<string, string>][] = [
	['a chat by LID, from the phone', '', { from: `${LID}@lid`, sender_pn: `${PN}@s.whatsapp.net` }],
	['a chat by LID, from a linked device', ':5', { from: `${LID}:5@lid`, sender_pn: `${PN}@s.whatsapp.net` }],
	['a chat by number, from the phone', '', { from: `${PN}@s.whatsapp.net`, sender_lid: `${LID}@lid` }],
	['a chat by number, from a linked device', ':5', { from: `${PN}:5@s.whatsapp.net`, sender_lid: `${LID}@lid` }],
	[
		'a group by LID, from a linked device',
		':5',
		{
			from: GROUP,
			participant: `${LID}:5@lid`,
			participant_pn: `${PN}@s.whatsapp.net`,
			addressing_mode: 'lid'
		}
	],
	[
		'a group by number, from the phone',
		'',
		{ from: GROUP, participant: `${PN}@s.whatsapp.net`, participant_lid: `${LID}@lid`, addressing_mode: 'pn' }
	]
]

const setup = async () => {
	sent = []
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
		auth: state,
		markOnlineOnConnect: false,
		defaultQueryTimeoutMs: 200,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
	})
	const { keys } = sock.authState
	const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')
	let count = 0
	return {
		sock,
		keys,
		savedKeys: state.keys,
		migrate,
		deliver: async (attrs: Record<string, string>, more: BinaryNode[] = []) => {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: { id: `KNOWN-PAIR-${count++}`, type: 'text', t: String(unixTimestampSeconds()), ...attrs },
				content: [
					{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'hello' }).finish() },
					...more
				]
			})
		},
		teardown: async () => {
			jest.restoreAllMocks()
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('messages of a contact whose LID is known', () => {
	it.each(senders)('do not look for sessions to move again: %s', async (_, device, attrs) => {
		const { sock, keys, savedKeys, migrate, deliver, teardown } = await setup()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
			await keys.set({ session: { [`${LID}_1.${device.slice(1) || '0'}`]: openSession() as never } })
			const get = jest.spyOn(savedKeys, 'get')
			const set = jest.spyOn(savedKeys, 'set')
			await deliver(attrs)
			await deliver(attrs)
			expect(migrate).not.toHaveBeenCalled()
			expect(get.mock.calls.filter(([type]) => type === 'lid-mapping')).toEqual([])
			expect(set.mock.calls.filter(([data]) => 'lid-mapping' in data)).toEqual([])
		} finally {
			await teardown()
		}
	})

	it.each(senders.filter(([name]) => name !== 'a chat by LID, from the phone'))(
		'still move a session that was left at the phone number: %s',
		async (_, device, attrs) => {
			const { sock, keys, deliver, teardown } = await setup()
			try {
				await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
				const number = device.slice(1) || '0'
				await keys.set({
					session: {
						[`${PN}.${number}`]: openSession() as never,
						// another device's session doesn't count
						[`${LID}_1.${number === '0' ? 7 : 0}`]: openSession() as never
					}
				})
				await deliver(attrs)
				const rows = await keys.get('session', [`${PN}.${number}`, `${LID}_1.${number}`])
				expect(rows[`${PN}.${number}`]).toBeFalsy()
				expect(rows[`${LID}_1.${number}`]).toBeTruthy()
			} finally {
				await teardown()
			}
		}
	)

	it.each(senders.filter(([, device]) => device))(
		"also move the phone's session, which its own messages by LID leave alone: %s",
		async (_, device, attrs) => {
			const { sock, keys, migrate, deliver, teardown } = await setup()
			try {
				await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
				await keys.set({
					session: {
						[`${LID}_1.${device.slice(1)}`]: openSession() as never,
						[`${PN}.0`]: openSession() as never
					}
				})
				await deliver(attrs)
				const rows = await keys.get('session', [`${PN}.0`, `${LID}_1.0`])
				expect(rows[`${PN}.0`]).toBeFalsy()
				expect(rows[`${LID}_1.0`]).toBeTruthy()

				await deliver(attrs)
				expect(migrate).toHaveBeenCalledTimes(1)
			} finally {
				await teardown()
			}
		}
	)

	it('complete a pair of which only one direction was saved', async () => {
		const { sock, keys, savedKeys, migrate, deliver, teardown } = await setup()
		try {
			await keys.set({ session: { [`${LID}_1.5`]: openSession() as never } })
			const updates: unknown[] = []
			sock.ev.on('lid-mapping.update', pair => updates.push(pair))
			const set = savedKeys.set.bind(savedKeys)
			const spy = jest.spyOn(savedKeys, 'set').mockImplementation(async data => {
				if (!('lid-mapping' in data)) return set(data)
				await set({ 'lid-mapping': { [PN]: LID } })
				throw new Error('disk full')
			})
			const attrs = { from: `${LID}:5@lid`, sender_pn: `${PN}@s.whatsapp.net` }
			await deliver(attrs)
			expect(migrate).toHaveBeenCalledTimes(1)
			expect(updates).toEqual([])

			spy.mockRestore()
			await deliver(attrs)
			const reverse = `${LID}_reverse`
			expect((await savedKeys.get('lid-mapping', [reverse]))[reverse]).toBe(PN)
			expect(updates).toHaveLength(1)
			expect(migrate).toHaveBeenCalledTimes(1)
		} finally {
			await teardown()
		}
	})

	it.each(senders)('update a mapping that changed: %s', async (_, device, attrs) => {
		const { sock, keys, migrate, deliver, teardown } = await setup()
		const { lidMapping } = sock.signalRepository
		try {
			await lidMapping.storeLIDPNMappings([
				{ lid: `${LID}@lid`, pn: '15550000003@s.whatsapp.net' },
				{ lid: '200000000000009@lid', pn: `${PN}@s.whatsapp.net` }
			])
			await keys.set({ session: { [`${LID}_1.${device.slice(1) || '0'}`]: openSession() as never } })
			await deliver(attrs)
			expect(migrate).toHaveBeenCalledTimes(1)
			expect(await lidMapping.getLIDForPN(`${PN}@s.whatsapp.net`)).toBe(`${LID}@lid`)
		} finally {
			await teardown()
		}
	})

	it('move a status session that was left behind, although the chat has one at the LID', async () => {
		const { sock, keys, deliver, teardown } = await setup()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
			await keys.set({
				session: { [`${LID}_1.5`]: openSession() as never, [`${PN}.5_status`]: openSession() as never }
			})
			await deliver(
				{ from: 'status@broadcast', participant: `${PN}:5@s.whatsapp.net`, participant_lid: `${LID}@lid` },
				[{ tag: 'meta', attrs: { session_scope: 'status' } }]
			)
			const rows = await keys.get('session', [`${PN}.5_status`, `${LID}_1.5_status`])
			expect(rows[`${PN}.5_status`]).toBeFalsy()
			expect(rows[`${LID}_1.5_status`]).toBeTruthy()
		} finally {
			await teardown()
		}
	})

	it('move again when the store cannot tell whether the LID has a session', async () => {
		const { sock, keys, migrate, deliver, teardown } = await setup()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
			await keys.set({ session: { [`${LID}_1.0`]: openSession() as never } })
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) =>
				seen.push(...messages.map(({ message }) => message!.conversation!))
			)
			jest.spyOn(keys, 'get').mockRejectedValueOnce(new Error('the store is busy'))
			await deliver({ from: `${PN}@s.whatsapp.net`, sender_lid: `${LID}@lid` })
			sock.ev.flush()
			expect(migrate).toHaveBeenCalledTimes(1)
			expect(seen).toEqual(['hello'])
		} finally {
			await teardown()
		}
	})

	it('move again when the session at the LID is closed', async () => {
		const { sock, keys, migrate, deliver, teardown } = await setup()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }])
			const closed = openSession()
			closed._sessions.base.indexInfo.closed = 1
			await keys.set({ session: { [`${LID}_1.0`]: closed as never } })
			const attrs = { from: `${PN}@s.whatsapp.net`, sender_lid: `${LID}@lid` }
			await deliver(attrs)
			expect(migrate).toHaveBeenCalledTimes(1)

			await keys.set({ session: { [`${LID}_1.0`]: openSession() as never } })
			await deliver(attrs)
			expect(migrate).toHaveBeenCalledTimes(1)
		} finally {
			await teardown()
		}
	})
})
