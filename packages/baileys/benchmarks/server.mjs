// A small WhatsApp server on this machine, in a process of its own so that its work and memory are not measured.
// It lets any account sign in, answers every query, and sends messages from people with real Signal sessions.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { deflateSync } from 'node:zlib'
import { WebSocketServer } from 'ws'
import { loadLibrary, OWN_PACKAGE, SEEDS } from './library.mjs'
import { acceptClient, makeCertificates } from './noise-server.mjs'
import { FIRST_PERSON, groupNode, indexOf, lidOf, makePerson, membersOf, messageNode, pnOf, times } from './people.mjs'

// always this checkout, so that both sides talk to the same server
const baileys = await loadLibrary(OWN_PACKAGE, SEEDS.server)
const { Curve, decodeBinaryNode, encodeBinaryNode, encodeWAMessage, proto, unpadRandomMax16 } = baileys

const serverKey = Curve.generateKeyPair()
const { root, chain } = makeCertificates({ proto, Curve }, serverKey)

/** By the number of the account: its open connection, and what it sent. */
const accounts = new Map()
const accountOf = index => {
	if (!accounts.has(index)) accounts.set(index, { sent: [], prepared: [], offline: [], unread: new Set() })
	return accounts.get(index)
}

const people = new Map()
const personOf = index => {
	if (!people.has(index)) people.set(index, makePerson(baileys, index))
	return people.get(index)
}

const secretOf = index => Buffer.alloc(32, `secret ${index} `)

const bigEndian = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return bytes
}

const bundleNode = jid => {
	const { registrationId, identityKey, signedPreKey } = personOf(indexOf(jid)).bundle
	return {
		tag: 'user',
		attrs: { jid },
		content: [
			{ tag: 'registration', attrs: {}, content: bigEndian(registrationId, 4) },
			{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
			{ tag: 'identity', attrs: {}, content: identityKey.subarray(1) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: bigEndian(signedPreKey.keyId, 3) },
					{ tag: 'value', attrs: {}, content: signedPreKey.publicKey.subarray(1) },
					{ tag: 'signature', attrs: {}, content: signedPreKey.signature }
				]
			}
		]
	}
}

/** Everyone has only their phone. */
const devicesNode = ({ attrs: { jid } }) => ({
	tag: 'user',
	attrs: { jid },
	content: [
		{
			tag: 'devices',
			attrs: {},
			content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }]
		},
		{ tag: 'lid', attrs: { val: lidOf(indexOf(jid)) } }
	]
})

const childOf = (node, tag) => node?.content?.find?.(child => child.tag === tag)

const ANSWERS = {
	count: () => [{ tag: 'count', attrs: { value: '812' } }],
	digest: () => [{ tag: 'digest', attrs: {} }],
	media_conn: () => [
		{
			tag: 'media_conn',
			attrs: { auth: 'benchmark', ttl: '86400' },
			content: [{ tag: 'host', attrs: { hostname: mediaHost } }]
		}
	],
	privacy: () => [
		{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } }] }
	],
	key: ({ content }) => [{ tag: 'list', attrs: {}, content: content.map(({ attrs }) => bundleNode(attrs.jid)) }],
	usync: usync => [
		{
			tag: 'usync',
			attrs: usync.attrs,
			content: [{ tag: 'list', attrs: {}, content: childOf(usync, 'list').content.map(devicesNode) }]
		}
	],
	query: (_, { to }, account) => [groupNode(to, [account, ...membersOf(to)])]
}

/**
 * What waited for the account while it was away. The connection is lost after every part but the last, when the account
 * has read all of it but doesn't know yet whether there is more.
 */
const deliverOffline = account => {
	const { ws, send, offline } = account
	const nodes = offline.shift() ?? []
	const end = { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: String(nodes.length) } }] }
	account.unread = new Set(nodes.map(({ attrs }) => attrs.id))
	account.onRead = offline.length ? () => ws.terminate() : undefined
	if (nodes.length)
		send({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: String(nodes.length) } }] })
	send(...nodes, ...(offline.length ? [] : [end]))
}

const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
wss.on('connection', ws => {
	let seal
	let account
	let index
	const send = (...nodes) => ws.send(Buffer.concat(nodes.map(node => seal(encodeBinaryNode(node)))))
	const receive = acceptClient(
		{ proto, Curve },
		{
			serverKey,
			chain,
			send: data => ws.send(data),
			onOpen: (sealer, payload) => {
				seal = sealer
				index = indexOf(`${proto.ClientPayload.decode(payload).username}@s.whatsapp.net`)
				account = accountOf(index)
				Object.assign(account, { ws, send })
				send({ tag: 'success', attrs: { t: '1750000000', lid: lidOf(index).replace('@', ':1@') } })
				deliverOffline(account)
			},
			onFrame: async data => {
				const node = await decodeBinaryNode(data)
				const { tag, attrs, content } = node
				if (tag === 'message') {
					send({ tag: 'ack', attrs: { class: 'message', id: attrs.id, from: attrs.to, t: '1750000000' } })
					account.sent.push(node)
				} else if (tag === 'iq' && attrs.type !== 'result') {
					const answer = ANSWERS[content?.[0]?.tag]?.(content[0], attrs, index)
					send({ tag: 'iq', attrs: { id: attrs.id, from: attrs.to, type: 'result' }, content: answer })
				} else if (tag === 'receipt') {
					account.unread.delete(attrs.id)
					if (!account.unread.size) account.onRead?.()
				}
			}
		}
	)
	ws.on('message', receive)
})

/** Files that were uploaded, by their path. A real certificate, because the library only talks to `https` hosts. */
const files = new Map()
const pem = execFileSync(
	'openssl',
	'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=127.0.0.1 -keyout - -out -'.split(
		' '
	),
	{ stdio: ['ignore', 'pipe', 'ignore'] }
)
const media = createServer({ key: pem, cert: pem }, async (request, response) => {
	const path = request.url.split('?')[0]
	if (request.method === 'POST') {
		files.set(path, Buffer.concat(await request.toArray()))
		response.end(JSON.stringify({ url: `https://${mediaHost}${path}`, direct_path: path }))
	} else {
		const file = files.get(path)
		response.writeHead(file ? 200 : 404).end(file)
	}
})
// a slow client, such as one under valgrind, may still count on an idle connection
media.keepAliveTimeout = 0
await new Promise(resolve => media.listen(0, '127.0.0.1', resolve))
const mediaHost = `127.0.0.1:${media.address().port}`

const textOf = data => {
	const message = proto.Message.decode(unpadRandomMax16(data))
	return message.deviceSentMessage?.message ?? message
}

/** Everyone who got a message, or a new key for its group, of their own. */
const recipientsOf = ({ content }) => childOf({ content }, 'participants')?.content ?? []

/** What the recipient of a message reads. In a group that is the first member. */
const read = async (node, from) => {
	const {
		attrs: { to },
		content
	} = node
	const reader = to.endsWith('@g.us') ? membersOf(to)[0] : indexOf(to)
	const { signal } = personOf(reader)
	const recipients = recipientsOf(node)
	const own = recipients.find(({ attrs }) => indexOf(attrs.jid) === reader)
	if (own && to.endsWith('@g.us')) {
		const missing = membersOf(to).length - recipients.length
		if (missing > 0) throw new Error(`${missing} members didn't get the key of the group`)
	}

	let message
	for (const { attrs, content: ciphertext } of own?.content ?? []) {
		message = textOf(await signal.decryptMessage({ jid: from, type: attrs.type, ciphertext }))
		const item = message.senderKeyDistributionMessage
		if (item) await signal.processSenderKeyDistributionMessage({ item, authorJid: from })
	}

	const group = content.find(({ attrs }) => attrs.type === 'skmsg')
	if (group) message = textOf(await signal.decryptGroupMessage({ group: to, authorJid: from, msg: group.content }))
	return message.conversation || message.extendedTextMessage?.text
}

/** The next `count` messages that the account sends, or has sent. */
const takeSent = async (account, count) => {
	const { sent } = accountOf(account)
	for (let i = 0; sent.length < count && i < 1000; i++) await new Promise(resolve => setTimeout(resolve, 10))
	return sent.splice(0)
}

const commands = {
	/** The people who will write to the account. */
	people: ({ count = 20 }) =>
		times(count, index => personOf(FIRST_PERSON + index)).map(({ lid, bundle }) => ({ lid, bundle })),
	/** They read a first message from the account, so that they don't send pre-key messages. */
	greet: async ({ from, greetings }) => {
		for (const [index, greeting] of greetings.entries()) {
			await personOf(FIRST_PERSON + index).signal.decryptMessage({ jid: from, ...greeting })
		}
	},
	/** The keys with which the people will write to a group. */
	groupKeys: ({ group, count }) =>
		Promise.all(
			times(count, async index => {
				const { signal, lid } = personOf(FIRST_PERSON + index)
				const { senderKeyDistributionMessage } = await signal.encryptGroupMessage({
					group,
					meId: lid,
					data: Buffer.from('hello')
				})
				return { lid, key: senderKeyDistributionMessage }
			})
		),
	/** Strangers get the public keys of the account, and will start a session with it. */
	meet: async ({ to, bundle, first, count }) => {
		for (let index = first; index < first + count; index++) {
			await personOf(index).signal.injectE2ESession({ jid: to, session: bundle })
		}
	},
	/** Makes `count` messages to the account, which are sent later. */
	prepare: async ({ account, to, count, first, from = FIRST_PERSON, senders = 20, group, secrets }) => {
		const nodes = []
		for (let index = first; index < first + count; index++) {
			const { signal, lid, pn } = personOf(from + (index % senders))
			const data = encodeWAMessage({
				conversation: `message ${index}`,
				...(secrets && { messageContextInfo: { messageSecret: secretOf(index) } })
			})
			const { ciphertext, type = 'skmsg' } = group
				? await signal.encryptGroupMessage({ group, meId: lid, data })
				: await signal.encryptMessage({ jid: to, data })
			const node = messageNode(index, ciphertext)
			Object.assign(
				node.attrs,
				group ? { from: group, participant: lid, participant_pn: pn } : { from: lid, sender_pn: pn }
			)
			node.content[0].attrs.type = type
			nodes.push(node)
		}

		accountOf(account).prepared = nodes
	},
	/** Sends the messages that were prepared, all at once. */
	burst: ({ account }) => {
		const { send, prepared } = accountOf(account)
		send(...prepared)
	},
	/** Keeps the messages that were prepared until the account connects, in as many parts as it will connect. */
	hold: ({ account, parts }) => {
		const { prepared, offline } = accountOf(account)
		const size = prepared.length / parts
		offline.push(...times(parts, index => prepared.slice(index * size, (index + 1) * size)))
		for (const node of prepared) node.attrs.offline = '1'
	},
	/** The chats that the phone of the account sends to it, as a message from itself. */
	prepareHistory: async ({ account, to, bundle, round, chats, messages }) => {
		const { signal, pn } = personOf(account)
		if (!round) await signal.injectE2ESession({ jid: to, session: bundle })
		const conversations = times(chats, chat => {
			const id = lidOf(200_000 + round * chats + chat)
			return {
				id,
				pnJid: pnOf(200_000 + round * chats + chat),
				lidJid: id,
				messages: times(messages, index => ({
					message: {
						key: { remoteJid: id, id: `3EB0${round}F${chat}F${index}`, fromMe: index % 2 === 0 },
						messageTimestamp: 1_750_000_000 + index,
						message: {
							conversation: `message ${index}`,
							messageContextInfo: { messageSecret: Buffer.alloc(32, chat + index) }
						}
					}
				}))
			}
		})
		const { HistorySyncType } = proto.Message
		const history = proto.HistorySync.encode({
			syncType: HistorySyncType.RECENT,
			conversations,
			phoneNumberToLidMappings: conversations.map(({ pnJid, lidJid }) => ({ pnJid, lidJid }))
		}).finish()
		const historySyncNotification = {
			syncType: HistorySyncType.RECENT,
			chunkOrder: round + 1,
			progress: 50,
			initialHistBootstrapInlinePayload: deflateSync(history)
		}
		const type = proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION
		const data = encodeWAMessage({ protocolMessage: { type, historySyncNotification } })
		const { ciphertext, type: encryption } = await signal.encryptMessage({ jid: to, data })
		const node = messageNode(900_000 + round, ciphertext)
		node.attrs = { id: node.attrs.id, t: node.attrs.t, from: pn, category: 'peer', type: 'protocol' }
		node.content[0].attrs.type = encryption
		accountOf(account).prepared = [node]
	},
	/** The texts that the others got from the account, once there are `count`. */
	read: async ({ account, count, from }) => {
		const texts = []
		for (const node of await takeSent(account, count)) texts.push(await read(node, from))
		return texts
	},
	/** How many people got something of their own with each message. */
	recipients: async ({ account, count }) => (await takeSent(account, count)).map(node => recipientsOf(node).length)
}

process.on('message', async ({ id, command, ...options }) => {
	try {
		process.send({ id, result: await commands[command](options) })
	} catch (error) {
		process.send({ id, error: `the server could not ${command}: ${error?.stack ?? error}` })
	}
})
process.on('disconnect', () => process.exit(0))
if (!wss.address()) await once(wss, 'listening')
process.send({ url: `ws://127.0.0.1:${wss.address().port}`, root })
