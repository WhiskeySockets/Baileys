import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** fake socket client that never connects and records each frame the socket sends */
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
const { decodeBinaryNode } = await import('../../WABinary')
const { MISSING_KEYS_ERROR_TEXT } = await import('../../Utils/decode-wa-message')
const { makeSession } = await import('../TestUtils/session')

const GROUP = '120363000000000000@g.us'
const OTHER_GROUP = '120363000000000001@g.us'
const SENDER = '100000000000000@lid'

const stickerStanza = (from = GROUP): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'STICKER1',
		from,
		participant: SENDER,
		type: 'media',
		t: Math.floor(Date.now() / 1000).toString()
	},
	content: [
		{
			tag: 'plaintext',
			attrs: { mediatype: 'sticker' },
			content: proto.Message.encode({ stickerMessage: { mimetype: 'image/webp', fileLength: 1024 } }).finish()
		}
	]
})

/** the Noise handshake never runs, so a sent frame is plain: the intro, a length of 3 bytes, then the node */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async (config: { shouldSyncHistoryMessage?: () => boolean } = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false, ...config })
	const ws = sock.ws as unknown as FakeSocketClient
	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

	return {
		sock,
		ws,
		/** stanza ids the socket sent a receipt for, one entry per receipt */
		receipts: async () =>
			(await Promise.all(ws.sent.map(decodeSentFrame)))
				.filter(node => node.tag === 'receipt')
				.map(node => node.attrs.id),
		/** what the socket answered a stanza with: the tag, then the type of a receipt or the error of an ack */
		answers: async () =>
			(await Promise.all(ws.sent.map(decodeSentFrame)))
				.filter(({ tag }) => tag === 'receipt' || tag === 'ack')
				.map(({ tag, attrs }) => [tag, attrs.type !== 'text' && attrs.type, attrs.error].filter(Boolean).join(' ')),
		/** releases buffered events, then returns every upserted message */
		upserts: async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const waitFor = async (check: () => Promise<boolean>) => {
	for (let waited = 0; !(await check()) && waited < 2000; waited += 10) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}

	expect(await check()).toBe(true)
}

describe('a redelivered message stanza', () => {
	it('upserts a sticker that WhatsApp delivers twice only once', async () => {
		const { ws, receipts, upserts, teardown } = await setup()
		try {
			ws.emit('CB:message', stickerStanza())
			await waitFor(async () => (await upserts()).some(msg => msg.key.id === 'STICKER1'))

			// the redelivery comes after the event buffer flushed, so the buffer cannot merge the two
			ws.emit('CB:message', stickerStanza())
			await waitFor(async () => (await receipts()).filter(id => id === 'STICKER1').length === 2)

			expect((await upserts()).filter(msg => msg.key.id === 'STICKER1')).toHaveLength(1)
		} finally {
			await teardown()
		}
	})

	it('upserts one message id from one sender in two chats twice', async () => {
		const { ws, upserts, teardown } = await setup()
		try {
			ws.emit('CB:message', stickerStanza())
			ws.emit('CB:message', stickerStanza(OTHER_GROUP))
			const chats = async () => (await upserts()).filter(msg => msg.key.id === 'STICKER1').map(msg => msg.key.remoteJid)
			await waitFor(async () => (await chats()).length === 2)

			expect((await chats()).sort()).toEqual([GROUP, OTHER_GROUP])
		} finally {
			await teardown()
		}
	})

	it('keeps the public upsertMessage free of the claim', async () => {
		const { sock, upserts, teardown } = await setup()
		try {
			const msg: WAMessage = {
				key: { remoteJid: GROUP, fromMe: false, id: 'INJECTED1', participant: SENDER },
				message: { conversation: 'hello' },
				messageTimestamp: Math.floor(Date.now() / 1000)
			}
			await sock.upsertMessage(msg, 'notify')
			await upserts()
			await sock.upsertMessage(msg, 'notify')

			expect((await upserts()).filter(upsert => upsert.key.id === 'INJECTED1')).toHaveLength(2)
		} finally {
			await teardown()
		}
	})

	it('upserts a redelivery again when the first upsert failed before processMessage', async () => {
		// the socket calls this callback once per sync type at start, so count only the calls after setup
		let armed = false
		let calls = 0
		const shouldSyncHistoryMessage = () => {
			if (!armed) return true
			calls++
			if (calls === 1) throw new Error('synthetic callback failure')
			return false
		}

		const { ws, upserts, teardown } = await setup({ shouldSyncHistoryMessage })
		armed = true
		const historyStanza = (): BinaryNode => ({
			tag: 'message',
			attrs: {
				id: 'HISTORY1',
				from: GROUP,
				participant: SENDER,
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString()
			},
			content: [
				{
					tag: 'plaintext',
					attrs: {},
					content: proto.Message.encode({
						protocolMessage: { type: 5, historySyncNotification: { syncType: 2 } }
					}).finish()
				}
			]
		})
		try {
			ws.emit('CB:message', historyStanza())
			await waitFor(async () => calls === 1)
			await upserts()

			ws.emit('CB:message', historyStanza())
			await waitFor(async () => calls === 2)
		} finally {
			await teardown()
		}
	})

	it.each([
		'same addresses',
		'no alternate address',
		'only a sender key and no alternate address',
		'group status',
		'after 1024 others'
	])('keeps an offline message readable when its second copy fails to decrypt (%s)', async variant => {
		const { sock, ws, answers, upserts, teardown } = await setup()
		const stanza = (attrs = {}, types = ['skmsg']): BinaryNode => ({
			tag: 'message',
			attrs: {
				id: 'TWICE',
				from: GROUP,
				participant: SENDER,
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString(),
				offline: '1',
				...attrs
			},
			content: types.map(type => ({ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([1]) }))
		})
		const encode = (message: NonNullable<WAMessage['message']>) =>
			Buffer.concat([proto.Message.encode(message).finish(), Buffer.from([1])])
		const body = { conversation: 'readable' }
		try {
			sock.ev.buffer()
			sock.ev.buffer()
			sock.signalRepository.decryptGroupMessage = async () =>
				encode(variant === 'group status' ? { groupStatusMessageV2: { message: body } } : body)
			ws.emit(
				'CB:message',
				stanza(variant.endsWith('no alternate address') ? { participant_pn: '15550000001@s.whatsapp.net' } : {})
			)
			await waitFor(async () => (await answers()).length === 1)

			for (let i = 0; variant === 'after 1024 others' && i < 1024; i++) {
				const key = { id: `LATER${i}`, remoteJid: GROUP, participant: SENDER, fromMe: false }
				await sock.upsertInboundMessage({ key, message: { conversation: 'later' } }, 'append')
			}

			sock.signalRepository.decryptGroupMessage = async () => {
				throw new Error('No session found to decrypt message')
			}

			sock.signalRepository.decryptMessage = async () => encode({ senderKeyDistributionMessage: {} })
			sock.signalRepository.processSenderKeyDistributionMessage = async () => {}

			ws.emit('CB:message', stanza({}, variant.startsWith('only a sender key') ? ['msg', 'skmsg'] : ['skmsg']))
			await waitFor(async () => (await answers()).length === 2)
			// the copy is handed over after the delay of a retry request
			await new Promise(resolve => setTimeout(resolve, 400))

			const found = (await upserts()).filter(({ key }) => key.id === 'TWICE')
			expect(found).toHaveLength(1)
			const { message } = found[0]!
			expect(message?.conversation ?? message?.groupStatusMessageV2?.message?.conversation).toBe('readable')
			expect(found[0]!.messageStubType ?? null).toBeNull()
		} finally {
			await teardown()
		}
	})
})

describe('a group message with a group part that opens', () => {
	it.each([
		{ order: ['msg', 'skmsg'], error: MISSING_KEYS_ERROR_TEXT, answer: 'receipt inactive', isRead: true },
		{ order: ['skmsg', 'msg'], error: MISSING_KEYS_ERROR_TEXT, answer: 'receipt inactive', isRead: true },
		{ order: ['msg', 'skmsg'], error: 'bad mac', answer: 'receipt retry', isRead: false }
	])('is answered with "$answer" when $order.0 comes first and the other part fails with "$error"', async row => {
		const { sock, ws, answers, upserts, teardown } = await setup()
		sock.signalRepository.decryptMessage = async () => {
			throw new Error(row.error)
		}

		sock.signalRepository.decryptGroupMessage = async () =>
			Buffer.concat([proto.Message.encode({ conversation: 'hello' }).finish(), Buffer.from([1])])
		try {
			ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id: 'PARTS',
					from: GROUP,
					participant: SENDER,
					type: 'text',
					t: Math.floor(Date.now() / 1000).toString()
				},
				content: row.order.map(type => ({ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([1]) }))
			})
			await waitFor(async () => (await answers()).length === 1)
			await new Promise(resolve => setTimeout(resolve, 400))

			expect(await answers()).toEqual([row.answer])
			const found = (await upserts()).filter(({ key }) => key.id === 'PARTS')
			expect(found.map(({ message }) => message?.conversation)).toEqual(['hello'])
			expect(found[0]!.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT).toBe(!row.isRead)
		} finally {
			await teardown()
		}
	})
})

describe('a failed session move for a sender we already know', () => {
	it.each([true, false])('still reads the message at the known LID (group: %s)', async group => {
		const { sock, ws, answers, upserts, teardown } = await setup()
		const pn = '15550000002@s.whatsapp.net'
		const lid = '100000000000000:5@lid'
		try {
			const repository = sock.signalRepository
			await repository.lidMapping.storeLIDPNMappings([{ pn, lid: SENDER }])
			const move = jest.spyOn(repository, 'migrateSession').mockRejectedValueOnce(new Error('store busy'))
			const decrypt = async () =>
				Buffer.concat([proto.Message.encode({ conversation: 'hello' }).finish(), Buffer.of(1)])
			repository.decryptMessage = decrypt
			repository.decryptGroupMessage = decrypt
			const stanza = stickerStanza()
			stanza.attrs = {
				id: 'MOVE',
				t: stanza.attrs.t!,
				type: 'text',
				...(group ? { from: GROUP, participant: lid, participant_pn: pn } : { from: lid, sender_pn: pn })
			}
			stanza.content = [{ tag: 'enc', attrs: { v: '2', type: group ? 'skmsg' : 'msg' }, content: Buffer.of(1) }]
			ws.emit('CB:message', stanza)
			await waitFor(async () => (await answers()).length === 1)
			expect(move).toHaveBeenCalledWith(pn, lid)
			expect((await upserts()).map(({ message }) => message?.conversation)).toEqual(['hello'])
		} finally {
			await teardown()
		}
	})
	it('does not decrypt under a conflicting pair when the move fails', async () => {
		const { sock, ws, answers, upserts, teardown } = await setup()
		try {
			const pn = '15550000002@s.whatsapp.net'
			const repository = sock.signalRepository
			await repository.lidMapping.storeLIDPNMappings([{ pn, lid: '100000000000001@lid' }])
			jest.spyOn(repository, 'migrateSession').mockRejectedValueOnce(new Error('store busy'))
			const decrypt = jest.spyOn(repository, 'decryptGroupMessage')
			const stanza = stickerStanza()
			stanza.attrs.participant_pn = pn
			stanza.content = [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.of(1) }]
			ws.emit('CB:message', stanza)
			await waitFor(async () => (await answers()).length === 1)
			expect(decrypt).not.toHaveBeenCalled()
			expect(await upserts()).toHaveLength(0)
		} finally {
			await teardown()
		}
	})
})

describe('two messages in one chat', () => {
	it.each([false, true])(
		'finishes the first session save before opening the next message (failure: %s)',
		async fail => {
			const { sock, ws, receipts, upserts, answers, teardown } = await setup()
			let release = () => {}

			const save = new Promise<void>(resolve => {
				release = resolve
			})
			const calls: number[] = []
			sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
				const id = Number(ciphertext[0])
				calls.push(id)
				if (id === 1) {
					await save
					if (fail) throw new Error('store busy')
				}

				return Buffer.concat([proto.Message.encode({ conversation: String(id) }).finish(), Buffer.of(1)])
			}

			try {
				for (const id of [1, 2]) {
					const stanza = stickerStanza()
					stanza.attrs.id = 'ORDER' + id
					stanza.attrs.type = 'text'
					stanza.content = [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.of(id) }]
					ws.emit('CB:message', stanza)
				}

				await waitFor(async () => calls.length > 0)
				expect(await upserts()).toHaveLength(0)
				expect(calls).toEqual([1])
				expect(await receipts()).toHaveLength(0)
				release()
				await waitFor(async () => (await receipts()).length === 2)
				expect(calls).toEqual([1, 2])
				expect(await receipts()).toEqual(['ORDER1', 'ORDER2'])
				expect(await answers()).toEqual([fail ? 'receipt retry' : 'receipt inactive', 'receipt inactive'])
				expect((await upserts()).map(msg => msg.key.id)).toEqual(['ORDER1', 'ORDER2'])
			} finally {
				release()
				await teardown()
			}
		}
	)
})

describe('group image recovered from the phone', () => {
	it.each([
		'phone first',
		'preview and device metadata',
		'direct first',
		'different group',
		'different sender',
		'different file',
		'changed caption',
		'changed mentions',
		'view once',
		'missing media key',
		'changed secret',
		'empty response'
	] as const)('%s', async scenario => {
		const { sock, teardown } = await setup()
		try {
			const key = { id: 'IMAGE1', remoteJid: GROUP, participant: SENDER, fromMe: false }
			const image = {
				caption: 'hello',
				fileSha256: Buffer.alloc(32, 1),
				fileEncSha256: Buffer.alloc(32, 2),
				mediaKey: scenario === 'missing media key' ? undefined : Buffer.alloc(32, 3),
				directPath: '/test',
				jpegThumbnail: Buffer.from([1]),
				viewOnce: scenario === 'view once' ? true : undefined
			}
			const original: WAMessage = { key, messageTimestamp: 1700000000, message: { imageMessage: image } }
			const events: (string | undefined)[] = []
			const updates: string[] = []
			sock.ev.on('messages.upsert', ({ messages, requestId }) => {
				for (const m of messages) if (m.key.id === key.id && m.message?.imageMessage) events.push(requestId)
			})
			sock.ev.on('chats.update', chats => {
				for (const chat of chats) if (chat.id) updates.push(chat.id)
			})
			const deliver = async (msg: WAMessage) => {
				await sock.upsertInboundMessage(msg, 'notify')
				sock.ev.flush()
			}

			if (scenario === 'direct first') await deliver(original)
			await sock.placeholderResendCache.set(key.id, { key: { ...key } })
			const bytes = proto.WebMessageInfo.encode({
				...original,
				key: { ...key, participant: undefined },
				message: scenario === 'empty response' ? undefined : original.message
			}).finish()
			await deliver({
				key: { id: 'RESPONSE', remoteJid: '1234567890@s.whatsapp.net', fromMe: true },
				messageTimestamp: 1700000001,
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
						peerDataOperationRequestResponseMessage: {
							stanzaId: 'REQUEST',
							peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes: bytes } }]
						}
					}
				}
			})
			const direct = structuredClone(original)
			const copy = direct.message!.imageMessage!
			if (scenario === 'preview and device metadata') {
				copy.jpegThumbnail = Buffer.from([2])
				copy.viewOnce = false
				direct.message!.messageContextInfo = { deviceListMetadataVersion: 2 }
				direct.message!.senderKeyDistributionMessage = { groupId: GROUP }
			}

			if (scenario === 'changed mentions') copy.contextInfo = { mentionedJid: [SENDER] }
			if (scenario === 'changed secret') direct.message!.messageContextInfo = { messageSecret: Buffer.alloc(32, 4) }
			if (scenario === 'different file') copy.fileSha256 = Buffer.alloc(32, 5)
			if (scenario === 'changed caption') copy.caption = 'changed'
			if (scenario === 'different group') direct.key.remoteJid = OTHER_GROUP
			if (scenario === 'different sender') direct.key.participant = '200000000000000@lid'
			await deliver(direct)
			if (scenario === 'phone first' || scenario === 'preview and device metadata') {
				expect(events).toStrictEqual(['REQUEST'])
				expect(updates).toContain(GROUP)
			} else if (scenario === 'direct first') expect(events).toStrictEqual([undefined, 'REQUEST'])
			else if (scenario === 'empty response') expect(events).toStrictEqual([undefined])
			else expect(events).toStrictEqual(['REQUEST', undefined])
		} finally {
			await teardown()
		}
	})
})
