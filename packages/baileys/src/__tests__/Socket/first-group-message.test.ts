import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationState, SignalDataTypeMap } from '../../Types'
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
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve } = await import('../../Utils/crypto')
const { encodeBigEndian, unpadRandomMax16 } = await import('../../Utils/generics')
const { xmppPreKey, xmppSignedPreKey } = await import('../../Utils/signal')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')
const { proto } = await import('../../../WAProto/index.js')

const logger = P({ level: 'silent' })
const GROUP = '120363000000001@g.us'
const ME = '100000000002:1@lid'
const MY_PHONE = '100000000002@lid'
const FRIEND = '300000000001@lid'
const memberJid = (i: number) => `${200000000000 + i}@lid`
const pass = () => new Promise<void>(resolve => setImmediate(resolve))

const makeStore = () => {
	const rows = new Map<string, unknown>()
	const keys: AuthenticationState['keys'] = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
				[id: string]: SignalDataTypeMap[T]
			},
		set: async data => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
	return { rows, keys }
}

/** Someone else's phone, with real encryption */
const makeContact = (jid: string) => {
	const { rows, keys } = makeStore()
	const creds = initAuthCreds()
	const preKey = Curve.generateKeyPair()
	rows.set('pre-key/1', preKey)
	const repository = makeLibSignalRepository(
		{ creds, keys: addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) },
		logger
	)
	const bundle: BinaryNode = {
		tag: 'user',
		attrs: { jid },
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
			{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
			xmppPreKey(preKey, 1),
			xmppSignedPreKey(creds.signedPreKey)
		]
	}
	return { jid, repository, bundle }
}

type Contact = ReturnType<typeof makeContact>

const MEMBERS = 40
const setup = async (members: Contact[]) => {
	const { rows, keys } = makeStore()
	const auth = {
		creds: { ...initAuthCreds(), me: { id: '100000000001:1@s.whatsapp.net', lid: ME, name: 'Me' } },
		keys
	}
	const friend = makeContact(FRIEND)
	const contacts = new Map([friend, makeContact(MY_PHONE), ...members].map(contact => [contact.jid, contact]))
	const state = { members: members.map(({ jid }) => jid) }

	const connect = async () => {
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth,
			logger,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 }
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
					const participants = state.members.map(jid => ({ tag: 'participant', attrs: { jid } }))
					const attrs = { id: GROUP, subject: 'Group', addressing_mode: 'lid', creation: '1', s_t: '1' }
					content = [{ tag: 'group', attrs, content: participants }]
				} else if (node.attrs.xmlns === 'usync') {
					const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
					const device = { tag: 'device', attrs: { id: '0' } }
					const devices = { tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: [device] }] }
					const users = getBinaryNodeChildren(list, 'user').map(({ attrs }) => ({
						tag: 'user',
						attrs: { jid: attrs.jid! },
						content: [devices]
					}))
					content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
				} else if (node.attrs.xmlns === 'encrypt' && getBinaryNodeChild(node, 'key')) {
					const users = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
					content = [{ tag: 'list', attrs: {}, content: users.map(({ attrs }) => contacts.get(attrs.jid!)!.bundle) }]
				}

				const result = { tag: 'iq', attrs: { type: 'result', id: node.attrs.id!, from: node.attrs.to! }, content }
				setImmediate(() => transport.emit(`TAG:${node.attrs.id}`, result))
			}
		}

		transport.onSent = () => void answer()
		await new Promise<void>(resolve => process.nextTick(resolve))
		sock.ev.emit('connection.update', { receivedPendingNotifications: true })
		return {
			sock,
			seen,
			send: (id: string, to = GROUP) => sock.relayMessage(to, { conversation: id }, { messageId: id }),
			messages: async () => {
				await pass()
				await answer()
				return seen.filter(node => node.tag === 'message')
			},
			keysAskedFor: () =>
				seen
					.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt')
					.flatMap(node => getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user'))
					.map(({ attrs }) => attrs.jid!)
		}
	}

	const sessions = () => members.filter(({ jid }) => rows.has(`session/${jid.split('@')[0]}_1.0`)).length
	/** waits until some of the sessions with the members are set up, but not all */
	const halfway = async () => {
		while (sessions() < 8) await pass()
		expect(sessions()).toBeLessThan(members.length)
	}

	return { ...(await connect()), connect, state, friend, sessions, halfway }
}

const receivers = (message: BinaryNode) =>
	getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to').map(({ attrs }) => attrs.jid!)

/** what a message has for one person alone: the text in a direct chat, the key in a group */
const readOwnPart = async ({ jid, repository }: Contact, message: BinaryNode) => {
	const all = getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to')
	const to = all.find(({ attrs }) => attrs.jid === jid)
	const enc = getBinaryNodeChild(to, 'enc')
	if (!enc) return
	const type = enc.attrs.type as 'pkmsg' | 'msg'
	const padded = await repository.decryptMessage({ jid: ME, type, ciphertext: enc.content as Uint8Array })
	return proto.Message.decode(unpadRandomMax16(padded))
}

/** what a member reads in a group message */
const readAs = async (member: Contact, message: BinaryNode) => {
	const { repository } = member
	const item = (await readOwnPart(member, message))?.senderKeyDistributionMessage
	if (item) {
		await repository.processSenderKeyDistributionMessage({ item, authorJid: ME })
	}

	const msg = getBinaryNodeChild(message, 'enc')!.content as Uint8Array
	const padded = await repository.decryptGroupMessage({ group: GROUP, authorJid: ME, msg })
	return proto.Message.decode(unpadRandomMax16(padded)).conversation
}

describe('the first message to a large group', () => {
	const everyone = () => Array.from({ length: MEMBERS }, (_, i) => makeContact(memberJid(i)))
	const open: Array<{ end: (error: undefined) => unknown }> = []
	const start = async (members = everyone()) => {
		const all = await setup(members)
		open.push(all.sock)
		return { ...all, all: members }
	}

	afterEach(async () => {
		for (const sock of open.splice(0)) await sock.end(undefined)
	})

	it('can be read by every member, and so can the messages sent right behind it', async () => {
		const { send, messages, all } = await start()
		await Promise.all([send('one'), send('two'), send('three')])
		const sent = await messages()
		expect(sent.map(({ attrs }) => attrs.id)).toEqual(['one', 'two', 'three'])
		expect(sent.map(message => receivers(message).length)).toEqual([MEMBERS, 0, 0])
		for (const member of all) {
			for (const message of sent) expect(await readAs(member, message)).toBe(message.attrs.id)
		}
	})

	it('does not hold up other chats', async () => {
		const { send, messages, friend, sock, halfway } = await start()
		await send('hello', FRIEND)
		const group = send('group')
		await halfway()
		await Promise.all([send('how', FRIEND), send('are you', FRIEND)])
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello', 'how', 'are you'])

		// and a message that arrives meanwhile is read
		const [hello] = await messages()
		expect((await readOwnPart(friend, hello!))?.conversation).toBe('hello')
		const reply = await friend.repository.encryptMessage({ jid: ME, data: Buffer.from('fine') })
		expect(Buffer.from(await sock.signalRepository.decryptMessage({ jid: FRIEND, ...reply })).toString()).toBe('fine')
		await group
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello', 'how', 'are you', 'group'])
	})

	it('reaches everyone with the next connection when the socket ends meanwhile', async () => {
		const { sock, send, messages, halfway, connect, sessions, all } = await start()
		const first = send('one').then(
			() => 'sent',
			() => 'failed'
		)
		await halfway()
		await sock.end(undefined)
		expect(await first).toBe('failed')
		expect(await messages()).toEqual([])

		const ready = sessions()
		const again = await connect()
		open.push(again.sock)
		await again.send('two')
		const [message] = await again.messages()
		expect(receivers(message!)).toHaveLength(MEMBERS)
		// sessions that were set up are used, not replaced
		expect(again.keysAskedFor()).toHaveLength(MEMBERS - ready)
		for (const member of all) expect(await readAs(member, message!)).toBe('two')
	})

	it('is followed by messages to the members of that time when somebody joins or leaves meanwhile', async () => {
		const members = everyone()
		const [late, ...others] = members as [Contact, ...Contact[]]
		const { sock, state, send, messages, halfway } = await start(members)
		state.members = others.map(({ jid }) => jid)
		const first = send('one')
		await halfway()
		const change = (tag: string, jid: string, id: string) =>
			sock.ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { id, from: GROUP, type: 'w:gp2', t: '1', participant: others[0]!.jid },
				content: [{ tag, attrs: {}, content: [{ tag: 'participant', attrs: { jid } }] }]
			})
		const left = others.at(-1)!
		change('add', late.jid, 'n1')
		change('remove', left.jid, 'n2')
		state.members = members.filter(member => member !== left).map(({ jid }) => jid)
		await first
		await send('two')

		const [one, two] = (await messages()) as [BinaryNode, BinaryNode]
		expect(receivers(one).sort()).toEqual(others.map(({ jid }) => jid).sort())
		expect(receivers(two)).toContain(late.jid)
		expect(receivers(two)).not.toContain(left.jid)
		expect(await readAs(late, two)).toBe('two')
		await expect(readAs(left, two)).rejects.toThrow()
	})

	it('reaches the others when the keys of one member cannot be used', async () => {
		const members = everyone()
		const broken = members[5]!
		const skey = getBinaryNodeChild(broken.bundle, 'skey')!
		;(getBinaryNodeChild(skey, 'signature')!.content as Uint8Array)[3]! ^= 1
		const { send, messages } = await start(members)
		await send('one')
		const [message] = await messages()
		expect(receivers(message!)).toHaveLength(MEMBERS - 1)
		expect(receivers(message!)).not.toContain(broken.jid)
		for (const member of members.filter(member => member !== broken)) {
			expect(await readAs(member, message!)).toBe('one')
		}
	})

	it('can be sent in a transaction of the app', async () => {
		const { sock, send, messages, sessions, all } = await start()
		await sock.authState.keys.transaction(async () => {
			await send('one')
			expect(sessions()).toBe(0)
		}, 'app')
		expect(sessions()).toBe(MEMBERS)
		const [message] = await messages()
		for (const member of all) expect(await readAs(member, message!)).toBe('one')
	})
})
