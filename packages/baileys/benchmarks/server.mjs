// A small WhatsApp server on this machine, in a process of its own so that its work and memory are not measured.
// It lets any account sign in, answers every query, and sends messages from people with real Signal sessions.
import { loadLibrary } from './library.mjs'
import { messageNode } from './cases.mjs'
import { acceptClient, makeCertificates } from './noise-server.mjs'
import { lidOf, makePerson } from './people.mjs'

const [, , packageDir] = process.argv
const { baileys, require } = await loadLibrary(packageDir)
const { Curve, decodeBinaryNode, encodeBinaryNode, encodeWAMessage, proto } = baileys
const { WebSocketServer } = require('ws')

const serverKey = Curve.generateKeyPair()
const { root, chain } = makeCertificates({ proto, Curve }, serverKey)
const connections = []
const people = Array.from({ length: 20 }, (_, index) => makePerson(baileys, 100 + index))
let waiting = []

const ANSWERS = {
	count: [{ tag: 'count', attrs: { value: '812' } }],
	digest: [{ tag: 'digest', attrs: {} }],
	media_conn: [
		{
			tag: 'media_conn',
			attrs: { auth: 'benchmark', ttl: '86400' },
			content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' } }]
		}
	]
}

const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
wss.on('connection', ws => {
	let seal
	const send = (...nodes) => ws.send(Buffer.concat(nodes.map(node => seal(encodeBinaryNode(node)))))
	const receive = acceptClient(
		{ proto, Curve },
		{
			serverKey,
			chain,
			send: data => ws.send(data),
			onOpen: sealer => {
				seal = sealer
				connections.push({ send })
				send({ tag: 'success', attrs: { t: '1750000000', lid: lidOf(0) } })
			},
			onFrame: async data => {
				const { tag, attrs, content } = await decodeBinaryNode(data)
				if (tag === 'message') {
					send({ tag: 'ack', attrs: { class: 'message', id: attrs.id, from: attrs.to, t: '1750000000' } })
				} else if (tag === 'iq' && attrs.type !== 'result') {
					const answer = ANSWERS[content?.[0]?.tag]
					send({ tag: 'iq', attrs: { id: attrs.id, from: '@s.whatsapp.net', type: 'result' }, content: answer })
				}
			}
		}
	)
	ws.on('message', receive)
})

const commands = {
	/** The people who will write to the account. */
	people: () => people.map(({ lid, bundle }) => ({ lid, bundle })),
	/** They read a first message from the account, so that they don't send pre-key messages. */
	greet: async ({ from, greetings }) => {
		for (const [index, greeting] of greetings.entries()) {
			await people[index].signal.decryptMessage({ jid: from, ...greeting })
		}
	},
	/** Makes `count` messages to the account, which are sent later. */
	prepare: async ({ to, count, first }) => {
		waiting = []
		for (let index = first; index < first + count; index++) {
			const { signal, lid, pn } = people[index % people.length]
			const data = encodeWAMessage({ conversation: `message ${index}` })
			const { ciphertext } = await signal.encryptMessage({ jid: to, data })
			const node = messageNode(index, ciphertext)
			Object.assign(node.attrs, { from: lid, sender_pn: pn })
			waiting.push(node)
		}
	},
	/** Sends the messages that were prepared, all at once. */
	burst: () => connections.at(-1).send(...waiting)
}

process.on('message', async ({ id, command, ...options }) => {
	process.send({ id, result: await commands[command](options) })
})
process.on('disconnect', () => process.exit(0))
wss.on('listening', () => process.send({ url: `ws://127.0.0.1:${wss.address().port}`, root }))
