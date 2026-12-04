import { jest } from '@jest/globals'
import { mkdtemp, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { AbstractSocketClient } from '../../Socket/Client/types'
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

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { Curve, generateSignalPubKey, encodeBigEndian, unpadRandomMax16, useMultiFileAuthState } = await import(
	'../../Utils'
)
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const OTHER_DEVICE = '100000000000001:5@lid'

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Me' }
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const ws = sock.ws as unknown as FakeSocketClient
	return {
		sock,
		ws,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

/** a well-formed retry receipt <keys> bundle */
const makeKeyBundle = (): BinaryNode => {
	const identity = Curve.generateKeyPair()
	const signed = Curve.generateKeyPair()
	const signature = Curve.sign(identity.private, generateSignalPubKey(signed.public))
	return {
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
			{ tag: 'identity', attrs: {}, content: Buffer.from(identity.public) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
					{ tag: 'value', attrs: {}, content: Buffer.from(signed.public) },
					{ tag: 'signature', attrs: {}, content: Buffer.from(signature) }
				]
			}
		]
	}
}

describe('retry receipts', () => {
	it('do not re-send a message someone else sent us', async () => {
		const { sock, ws, teardown } = await setup()
		const encrypted: string[] = []
		const repo = sock.signalRepository
		const encrypt = repo.encryptMessage.bind(repo)
		repo.encryptMessage = async args => {
			encrypted.push(proto.Message.decode(unpadRandomMax16(args.data)).conversation ?? '')
			return encrypt(args)
		}

		try {
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { from: OTHER_DEVICE, id: 'INCOMING_X', type: 'text', t: `${Math.floor(Date.now() / 1000)}` },
				content: [
					{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'text I never sent' }).finish() }
				]
			})
			await settle()

			ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { from: OTHER_DEVICE, id: 'INCOMING_X', type: 'retry', t: '1' },
				content: [
					{ tag: 'retry', attrs: { count: '1', id: 'INCOMING_X', t: '1', v: '1' } },
					{ tag: 'registration', attrs: {}, content: encodeBigEndian(4242) },
					makeKeyBundle()
				]
			})
			await settle(500)

			expect(encrypted).not.toContain('text I never sent')
		} finally {
			await teardown()
		}
	})
})

describe('malformed stanzas', () => {
	it('ignores a chatstate with no children', async () => {
		const { sock, ws, teardown } = await setup()
		const presence = jest.fn()
		sock.ev.on('presence.update', presence)
		try {
			expect(() =>
				ws.emit('CB:chatstate', { tag: 'chatstate', attrs: { from: '5550001111@s.whatsapp.net' }, content: [] })
			).not.toThrow()
			expect(presence).not.toHaveBeenCalled()
		} finally {
			await teardown()
		}
	})
})

describe('sender key distribution group ids', () => {
	it.each(['..\\..\\evil@g.us', '../../evil@g.us', 'x@g.us.evil', '123@s.whatsapp.net', ''])(
		'rejects %j',
		async groupId => {
			const { sock, teardown } = await setup()
			try {
				await expect(
					sock.signalRepository.processSenderKeyDistributionMessage({
						authorJid: OTHER_DEVICE,
						item: { groupId, axolotlSenderKeyDistributionMessage: Buffer.alloc(8) }
					})
				).rejects.toThrow(/group ID/i)
			} finally {
				await teardown()
			}
		}
	)
})

describe('useMultiFileAuthState file names', () => {
	it('keeps keys with path separators inside the auth folder', async () => {
		const folder = await mkdtemp(join(tmpdir(), 'baileys-auth-'))
		try {
			const { state } = await useMultiFileAuthState(folder)
			await state.keys.set({ session: { 'a\\..\\..\\b/../c': { x: 1 } as never } })
			const files = await readdir(folder)
			expect(files).toContain('session-a__..__..__b__..__c.json')
		} finally {
			await rm(folder, { recursive: true, force: true })
		}
	})
})
