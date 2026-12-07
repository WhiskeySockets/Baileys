import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BaileysEventMap, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')
const { compressGroupHistory, encodeGroupHistory, GROUP_HISTORY_MIMETYPE } = await import('../../Utils/group-history')
const { encryptedStream } = await import('../../Utils/messages-media')
const { makeGroupHistoryStore } = await import('../../Utils/group-history-store')

const ME_ID = '1234567890:1@s.whatsapp.net'
const ME_LID = '98765:1@lid'
const GROUP = '120363000000000000@g.us'
const SENDER = '55555@lid'
const now = Math.floor(Date.now() / 1000)

const makeBundle = async (receivers: string[]) => {
	const plain = compressGroupHistory(
		encodeGroupHistory({
			messages: [
				{
					key: { remoteJid: GROUP, fromMe: true, id: 'H2' },
					message: { conversation: 'from the sender' },
					messageTimestamp: now - 60
				},
				{
					key: { remoteJid: GROUP, fromMe: false, id: 'H1', participant: '66666@lid' },
					participant: '66666@lid',
					message: { conversation: 'from someone else' },
					messageTimestamp: now - 120
				}
			]
		})
	)
	const { encFilePath, mediaKey, fileSha256, fileEncSha256 } = await encryptedStream(plain, 'group-history')
	const body = await fs.readFile(encFilePath)
	await fs.unlink(encFilePath)
	const bundle: InstanceType<typeof proto.Message.MessageHistoryBundle> = proto.Message.MessageHistoryBundle.create({
		mimetype: GROUP_HISTORY_MIMETYPE,
		directPath: '/v/t62.1-24/1_2_n.enc?ccb=11-4',
		mediaKey,
		fileSha256,
		fileEncSha256,
		mediaKeyTimestamp: now,
		messageHistoryMetadata: { historyReceivers: receivers, oldestMessageTimestamp: now - 120, messageCount: 2 }
	})
	return { bundle, body }
}

const setup = async (
	config: { autoImportGroupHistory?: boolean } = {},
	session?: Awaited<ReturnType<typeof makeSession>>
) => {
	const { state, clear } = session ?? (await makeSession())
	state.creds.me = { id: ME_ID, lid: ME_LID, name: 'Test User' }
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false, ...config })
	const ws = sock.ws as unknown as FakeSocketClient
	const historySets: BaileysEventMap['messaging-history.set'][] = []
	sock.ev.on('messaging-history.set', data => historySets.push(data))
	return {
		sock,
		ws,
		historySets: () => {
			sock.ev.flush()
			return historySets
		},
		teardown: async (keepSession = false) => {
			await sock.end(undefined)
			if (!keepSession) await clear()
		}
	}
}

const settle = () => new Promise(resolve => setTimeout(resolve, 100))

const bundleStanza = (id: string, bundle: InstanceType<typeof proto.Message.MessageHistoryBundle>): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: GROUP, participant: SENDER, type: 'media', t: now.toString() },
	content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ messageHistoryBundle: bundle }).finish() }]
})

const bundleMessage = (bundle: unknown, timestamp = now): WAMessage => ({
	key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE1', participant: SENDER },
	message: { messageHistoryBundle: bundle as never },
	messageTimestamp: timestamp
})

describe('receiving group history bundles', () => {
	afterEach(() => jest.restoreAllMocks())

	it('importGroupHistoryBundle downloads the bundle and emits its messages as history', async () => {
		const { bundle, body } = await makeBundle(['98765@lid'])
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)))
		const { sock, historySets, teardown } = await setup()
		try {
			const imported = await sock.importGroupHistoryBundle(bundleMessage(bundle))
			expect(imported.map(m => m.key)).toEqual([
				{ remoteJid: GROUP, fromMe: false, id: 'H2', participant: SENDER },
				{ remoteJid: GROUP, fromMe: false, id: 'H1', participant: '66666@lid' }
			])
			expect(imported[0]!.groupHistoryIndividualMessageInfo?.bundleMessageKey?.id).toBe('BUNDLE1')
			expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('/v/t62.1-24/1_2_n.enc')
			const sets = historySets()
			expect(sets).toHaveLength(1)
			expect(sets[0]!.messages.map(m => m.key.id).sort()).toEqual(['H1', 'H2'])
			expect(sets[0]!.syncType).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it('refuses bundles for other receivers, own bundles and expired bundles', async () => {
		const { bundle } = await makeBundle(['11111@lid'])
		const { bundle: mine } = await makeBundle(['98765@lid'])
		const { sock, teardown } = await setup()
		try {
			await expect(sock.importGroupHistoryBundle(bundleMessage(bundle))).rejects.toThrow(/not addressed to me/)
			const own = bundleMessage(mine)
			own.key.fromMe = true
			await expect(sock.importGroupHistoryBundle(own)).rejects.toThrow(/received from others/)
			await expect(sock.importGroupHistoryBundle(bundleMessage(mine, now - 15 * 24 * 3600))).rejects.toThrow(/expired/)
		} finally {
			await teardown()
		}
	})

	it.each([
		[true, 1],
		[false, 0]
	])('with autoImportGroupHistory=%s imports a received bundle %i time(s)', async (autoImportGroupHistory, sets) => {
		const { bundle, body } = await makeBundle(['1234567890@s.whatsapp.net'])
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array(body)))
		const { ws, historySets, teardown } = await setup({ autoImportGroupHistory })
		try {
			const stanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'BUNDLE1', from: GROUP, participant: SENDER, type: 'media', t: now.toString() },
				content: [
					{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ messageHistoryBundle: bundle }).finish() }
				]
			}
			ws.emit('CB:message', stanza)
			await settle()
			ws.emit('CB:message', stanza)
			await settle()
			expect(historySets()).toHaveLength(sets)
			expect(fetchSpy).toHaveBeenCalledTimes(sets)
		} finally {
			await teardown()
		}
	})

	it('records the receivers of a notice from another member', async () => {
		const { sock, ws, teardown } = await setup()
		try {
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'NOTICE1', from: GROUP, participant: SENDER, type: 'text', t: now.toString() },
				content: [
					{
						tag: 'plaintext',
						attrs: {},
						content: proto.Message.encode({
							messageHistoryNotice: {
								messageHistoryMetadata: { historyReceivers: ['77777@lid'], messageCount: 3, oldestMessageTimestamp: 1 }
							}
						}).finish()
					}
				]
			})
			await settle()
			const store = makeGroupHistoryStore(sock.authState.keys)
			expect(await store.getReceiverState(GROUP, '77777@lid')).toBe('notice_sent')
		} finally {
			await teardown()
		}
	})

	it('imports one bundle per membership, also after a restart', async () => {
		const { bundle, body } = await makeBundle(['98765@lid'])
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array(body)))
		const session = await makeSession()
		const first = await setup({ autoImportGroupHistory: true }, session)
		first.ws.emit('CB:message', bundleStanza('B1', bundle))
		await settle()
		expect(first.historySets()).toHaveLength(1)
		await first.teardown(true)

		const second = await setup({ autoImportGroupHistory: true }, session)
		try {
			second.ws.emit('CB:message', bundleStanza('B2', bundle))
			await settle()
			expect(second.historySets()).toHaveLength(0)
			expect(fetchSpy).toHaveBeenCalledTimes(1)

			// rejoining starts a new membership
			second.sock.ev.emit('group-participants.update', {
				id: GROUP,
				author: SENDER,
				participants: [{ id: '98765@lid', admin: null }],
				action: 'add'
			})
			second.sock.ev.flush()
			await settle()
			second.ws.emit('CB:message', bundleStanza('B3', bundle))
			await settle()
			expect(second.historySets()).toHaveLength(1)
			expect(fetchSpy).toHaveBeenCalledTimes(2)
		} finally {
			await second.teardown()
		}
	})
})
