import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AuthenticationState, SignalDataTypeMap, SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	onSent?: () => void
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		this.onSent?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const GROUP = '120363000000001@g.us'
const ALICE = '200000000002@lid'
const BOB = '200000000003@lid'
const WRONG_HASH = '2:AAAAAAAA'
const TEXT: proto.IMessage = { conversation: 'hello' }

const createAuthState = (): AuthenticationState => {
	const rows = new Map<string, unknown>()
	return {
		creds: { ...initAuthCreds(), me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Me' } },
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async data => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
}

/** A socket whose server answers queries for the group with `members` and queries for devices with one device each */
const setup = async (config: Partial<SocketConfig> = {}) => {
	const state = { members: [ALICE], isAnnouncement: false, devices: {} as Record<string, BinaryNode[]> }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: createAuthState(),
		logger: P({ level: 'silent' }),
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
		makeSignalRepository: (auth, logger, lookup) => {
			const repo = makeLibSignalRepository(auth, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.encryptMessage = async () => ({ type: 'msg', ciphertext: Buffer.from('pairwise') })
			repo.encryptGroupMessage = async () => ({
				ciphertext: Buffer.from('group'),
				senderKeyDistributionMessage: Buffer.from('key')
			})
			return repo
		},
		...config
	})
	const transport = sock.ws as unknown as SyntheticSocket
	const seen: BinaryNode[] = []
	let read = 0
	const answer = async () => {
		while (read < transport.sent.length) {
			const frame = transport.sent[read++]!
			const start = frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3
			const node = await decodeBinaryNode(frame.subarray(start))
			seen.push(node)
			if (node.tag !== 'iq') continue
			let content: BinaryNode[] = []
			if (node.attrs.xmlns === 'w:g2' && node.attrs.type === 'get') {
				content = [
					{
						tag: 'group',
						attrs: { id: GROUP, subject: 'Group', addressing_mode: 'lid', creation: '1', s_t: '1' },
						content: [
							...(state.isAnnouncement ? [{ tag: 'default_sub_group', attrs: {} }] : []),
							...state.members.map(jid => ({ tag: 'participant', attrs: { jid } }))
						]
					}
				]
			} else if (node.attrs.xmlns === 'usync') {
				const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
				const users = getBinaryNodeChildren(list, 'user').map(({ attrs }) => ({
					tag: 'user',
					attrs: { jid: attrs.jid! },
					content: [
						{
							tag: 'devices',
							attrs: {},
							content: [
								{
									tag: 'device-list',
									attrs: {},
									content: state.devices[attrs.jid!] ?? [{ tag: 'device', attrs: { id: '0' } }]
								}
							]
						}
					]
				}))
				content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
			}

			const result = { tag: 'iq', attrs: { type: 'result', id: node.attrs.id!, from: node.attrs.to! }, content }
			setImmediate(() => {
				transport.emit('CB:iq,type:result', result)
				transport.emit(`TAG:${node.attrs.id}`, result)
			})
		}
	}

	transport.onSent = () => void answer()
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	const send = async (options: Partial<Parameters<typeof sock.relayMessage>[2]> = {}, message = TEXT) => {
		const id = options.messageId ?? `message-${seen.length}`
		await sock.relayMessage(GROUP, message, { messageId: id, ...options })
		await answer()
		return seen.find(node => node.tag === 'message' && node.attrs.id === id)!
	}

	/** ten messages without waiting for each other, in the order they went out */
	const sendTogether = async (meanwhile?: () => void) => {
		const ids = Array.from({ length: 10 }, (_, i) => `together-${i}`)
		const sends = ids.map(messageId => sock.sendMessage(GROUP, { text: 'hello' }, { messageId }))
		meanwhile?.()
		await Promise.all(sends)
		await answer()
		return seen.filter(node => node.tag === 'message' && ids.includes(node.attrs.id!))
	}

	return {
		sock,
		state,
		send,
		sendTogether,
		queries: () => seen.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'w:g2').length,
		/** the devices that got the group key with a message */
		receivers: (message: BinaryNode) =>
			getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to').map(({ attrs }) => attrs.jid),
		ack: (message: BinaryNode, attrs: BinaryNode['attrs']) =>
			sock.ws.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { from: GROUP, id: message.attrs.id, class: 'message', ...attrs }
			})
	}
}

describe('members of a group between messages', () => {
	let current: Awaited<ReturnType<typeof setup>> | undefined
	const start = async (config?: Partial<SocketConfig>) => (current = await setup(config))
	afterEach(async () => {
		await current?.sock.end(undefined)
		current = undefined
	})

	it('asks for them once, and sends the hash along when it did not ask', async () => {
		const { send, queries } = await start()
		expect((await send()).attrs.phash).toBeUndefined()
		expect((await send()).attrs.phash).toMatch(/^2:/)
		expect((await send()).attrs.phash).toMatch(/^2:/)
		expect(queries()).toBe(1)
	})

	it('asks once for ten messages sent at the same time, and keeps their order', async () => {
		const { sendTogether, receivers, queries } = await start()
		const messages = await sendTogether()
		expect(messages.map(({ attrs }) => attrs.id)).toEqual(Array.from({ length: 10 }, (_, i) => `together-${i}`))
		expect(messages.flatMap(receivers)).toEqual([ALICE])
		expect(queries()).toBe(1)
	})

	it('asks once for ten messages at the same time in an announcement group, and again for a later one', async () => {
		const { state, send, sendTogether, queries } = await start()
		state.isAnnouncement = true
		expect(await sendTogether()).toHaveLength(10)
		expect(queries()).toBe(1)
		await send()
		expect(queries()).toBe(2)
	})

	it.each([false, true])(
		'gives a member who joins while ten messages wait the group key once (announcement: %s)',
		async isAnnouncement => {
			const { sock, state, sendTogether, receivers } = await start()
			state.isAnnouncement = isAnnouncement
			const messages = await sendTogether(() => {
				state.members.push(BOB)
				sock.ws.emit('CB:notification,type:w:gp2', {
					tag: 'notification',
					attrs: { id: '1', from: GROUP, type: 'w:gp2', t: '1' },
					content: [{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: BOB } }] }]
				})
			})
			expect(messages).toHaveLength(10)
			expect(messages.flatMap(receivers).sort()).toEqual([ALICE, BOB])
		}
	)

	it('gives a new member the group key with the next message', async () => {
		const { sock, state, send, receivers, queries } = await start()
		expect(receivers(await send())).toEqual([ALICE])
		state.members.push(BOB)
		sock.ws.emit('CB:notification,type:w:gp2', {
			tag: 'notification',
			attrs: { id: '1', from: GROUP, type: 'w:gp2', t: '1' },
			content: [{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: BOB } }] }]
		})
		expect(receivers(await send())).toEqual([BOB])
		expect(queries()).toBe(2)
	})

	it('asks again after an ack with another hash, without the opt-in event', async () => {
		const { sock, state, send, ack, receivers, queries } = await start()
		const events: unknown[] = []
		sock.ev.on('messages.distribution-mismatch', event => events.push(event))
		await send()
		const message = await send()
		// the notification about this member never came
		state.members.push(BOB)
		ack(message, { phash: WRONG_HASH })
		expect(receivers(await send())).toEqual([BOB])
		expect(queries()).toBe(2)
		expect(events).toEqual([])
	})

	it('asks again after each ack with another hash, also within the minute of the last refresh', async () => {
		const { send, ack, queries } = await start()
		await send()
		ack(await send(), { phash: WRONG_HASH })
		await send()
		ack(await send(), { phash: WRONG_HASH })
		expect(queries()).toBe(2)
		await send()
		expect(queries()).toBe(3)
	})

	const device = (id: number, attrs = {}): BinaryNode => ({
		tag: 'device',
		attrs: { id: String(id), 'key-index': '1', ...attrs }
	})

	it('finds a second missed device within the minute of the last refresh', async () => {
		const { state, send, ack, receivers } = await start()
		await send()
		for (const [id, phash] of [
			[7, '2:AAAAAAAA'],
			[8, '2:BBBBBBBB']
		] as const) {
			// the notification about this device never came
			state.devices[ALICE] = [...(state.devices[ALICE] ?? [device(0)]), device(id)]
			ack(await send(), { phash })
			expect(receivers(await send())).toEqual([ALICE.replace('@', `:${id}@`)])
		}
	})

	it('leaves hosted devices out of the hash, as they get no group key', async () => {
		const { state, send, receivers } = await start()
		const plain = (await (await start()).send(), await current!.send()).attrs.phash
		state.devices[ALICE] = [device(0), device(99, { is_hosted: 'true' })]
		expect(receivers(await send())).toEqual([ALICE])
		expect((await send()).attrs.phash).toBe(plain)
	})

	it('asks again after WhatsApp refused a message', async () => {
		const { send, ack, queries } = await start()
		await send()
		ack(await send(), { error: '421' })
		await send()
		expect(queries()).toBe(2)
	})

	it.each([
		['a first message that asked', 0],
		['a first message that used the list', 1]
	])('asks again after a message ID was used twice, with %s', async (_, earlier) => {
		const { state, send, receivers, queries } = await start()
		for (let i = 0; i < earlier; i++) await send()
		await send({ messageId: 'twice' })
		// the notification about this member never came, and the ack can belong to either message
		state.members.push(BOB)
		await send({ messageId: 'twice' })
		expect(queries()).toBe(1)
		expect(receivers(await send())).toEqual([BOB])
	})

	it('keeps the list after an ack with the same hash or none', async () => {
		const { send, ack, queries } = await start()
		await send()
		const second = await send()
		ack(second, { phash: second.attrs.phash! })
		ack(await send(), {})
		await send()
		expect(queries()).toBe(1)
	})

	it.each([
		['useCachedGroupMetadata is false', { useCachedGroupMetadata: false }, TEXT],
		['the message is an edit, whose ack is not checked', { additionalAttributes: { edit: '1' } }, TEXT],
		['a reaction is removed', {}, { reactionMessage: { key: { remoteJid: GROUP, id: '1' }, text: '' } }],
		[
			'an edit is relayed without its attribute',
			{},
			{ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key: { remoteJid: GROUP, id: '1' } } }
		],
		['the caller sets the hash', { additionalAttributes: { phash: WRONG_HASH } }, TEXT]
	])('asks each time when %s', async (_, options, message) => {
		const { send, queries } = await start()
		await send()
		await send(options, message)
		await send(options, message)
		expect(queries()).toBe(3)
	})

	it('uses the list of the app when there is one', async () => {
		const { send, queries, receivers } = await start({
			cachedGroupMetadata: async id => ({ id, subject: '', owner: undefined, participants: [{ id: BOB }] })
		})
		const message = await send()
		expect(receivers(message)).toEqual([BOB])
		expect(message.attrs.phash).toBeUndefined()
		expect((await send()).attrs.phash).toBeUndefined()
		expect(queries()).toBe(0)
	})

	it('asks again on a new connection', async () => {
		const first = await start()
		await first.send()
		await first.sock.end(undefined)
		const second = await start()
		await second.send()
		expect(second.queries()).toBe(1)
	})
})
