import { jest } from '@jest/globals'
import { createDecipheriv } from 'node:crypto'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type { MediaConnInfo, WAMessage } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'
import { uploadThroughFetch } from '../TestUtils/runtime'

const ME = '11111:1@s.whatsapp.net'
const ME_LID = '91111:1@lid'
const GROUP = '120363000000000000@g.us'
const NEW_MEMBER = '92222@lid'
const OLD_MEMBER = '93333@lid'
const uploads: Buffer[] = []
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const encryptGroupMessage = jest.fn(async ({ data }: { data: Uint8Array }) => ({
	ciphertext: data,
	senderKeyDistributionMessage: Buffer.from('skdm')
}))
const fullRoster = {
	id: GROUP,
	addressingMode: 'lid',
	participants: [
		{ id: '91111@lid', admin: 'admin' },
		{ id: NEW_MEMBER, phoneNumber: '22222@s.whatsapp.net' },
		{ id: OLD_MEMBER }
	]
}
const groupMetadata = jest.fn(async () => fullRoster)
/** devices encryption fails for, as for a removed companion whose pre-keys WhatsApp refused */
const unencryptable = new Set<string>()
const mediaConn: MediaConnInfo = {
	auth: 'test-auth',
	ttl: 60,
	hosts: [{ hostname: 'upload.example.test', maxContentLengthBytes: 1024 * 1024 }],
	fetchDate: new Date()
}

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: ME, lid: ME_LID } },
			keys: { get: async () => ({}), set: async () => {}, transaction: async <T>(work: () => Promise<T>) => work() }
		},
		groupMetadata,
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			jidToSignalProtocolAddress: (jid: string) => jid,
			getSessionInfo: async () => undefined,
			injectE2ESession: async () => {},
			hasSenderKey: async () => true,
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ jid, data }: { jid: string; data: Uint8Array }) => {
				if (unencryptable.has(jid)) throw new Error('No session')
				return { type: 'msg', ciphertext: data }
			},
			encryptGroupMessage
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler: () => {},
		registerConnectionEndHandler: () => {},
		sendNode,
		receiptMutex: { mutex: async (_key: string, task: () => Promise<unknown>) => task() },
		onUnexpectedError: (err: Error) => {
			throw err
		},
		messageSecretStore: { remember: jest.fn(), get: async () => undefined },
		learnUsernames: () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { decodeGroupHistory, decompressGroupHistory } = await import('../../Utils/group-history')
const { getMediaKeys } = await import('../../Utils/messages-media')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

/** messages the app has stored, served through getMessage */
const stored = new Map<string, proto.IMessage>()

const now = Math.floor(Date.now() / 1000)
const history: WAMessage[] = [
	{
		key: { remoteJid: GROUP, fromMe: false, id: 'OLD1', participant: OLD_MEMBER },
		message: { conversation: 'first' },
		messageTimestamp: now - 600,
		userReceipt: [{ userJid: OLD_MEMBER, readTimestamp: now }]
	},
	{
		key: { remoteJid: GROUP, fromMe: true, id: 'OLD2' },
		message: { conversation: 'second' },
		messageTimestamp: now - 300,
		status: proto.WebMessageInfo.Status.SERVER_ACK
	}
]

const readUpload = async (body: BodyInit | null | undefined) =>
	Buffer.from(await new Response(body as BodyInit).arrayBuffer())

const decryptBundle = async (enc: Buffer, mediaKey: Uint8Array) => {
	const { cipherKey, iv } = await getMediaKeys(mediaKey, 'group-history')
	const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
	const plain = Buffer.concat([decipher.update(enc.subarray(0, -10)), decipher.final()])
	return decodeGroupHistory(decompressGroupHistory(plain))
}

/** the bundle is sent after an upload through the file system; give a loaded machine time */
const waitForFirstSend = async () => {
	for (let waited = 0; sendNode.mock.calls.length < 1 && waited < 10_000; waited += 10) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

const seedDevices = async (sock: Pick<ReturnType<typeof makeMessagesRecvSocket>, 'userDevicesCache'>) => {
	await sock.userDevicesCache.set('92222@lid', [{ user: '92222', server: 'lid', device: 0 }])
	await sock.userDevicesCache.set('93333@lid', [{ user: '93333', server: 'lid', device: 0 }])
	await sock.userDevicesCache.set('91111@lid', [
		{ user: '91111', server: 'lid', device: 0 },
		{ user: '91111', server: 'lid', device: 1 }
	])
}

const ackBundle = (sock: { ws: EventEmitter }, node: BinaryNode) =>
	sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: GROUP, id: node.attrs.id!, class: 'message' } })

const waitFor = async (check: () => boolean) => {
	for (let waited = 0; !check() && waited < 5_000; waited += 10) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

const decodeEnc = (enc: BinaryNode | undefined) => proto.Message.decode(unpadRandomMax16(enc!.content as Uint8Array))

describe('sendGroupHistory', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	uploadThroughFetch()

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		fetchUpload = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			// read the body before answering, as a real upload does; the encrypted file is deleted afterwards
			uploads.push(await readUpload(init?.body))
			return Response.json({ direct_path: '/group-history-path', url: 'https://x' })
		})
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			getMessage: async key => stored.get(key.id!)
		})
		await seedDevices(sock)
	})

	afterEach(() => {
		uploads.length = 0
		stored.clear()
		unencryptable.clear()
		// clear, not reset: resetting would drop the shared encryptGroupMessage implementation
		jest.clearAllMocks()
		jest.restoreAllMocks()
	})

	it('sends the bundle only to the receivers and my other devices, then the notice to the group', async () => {
		const sending = sock.sendGroupHistory(GROUP, ['22222@s.whatsapp.net'], history)
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		// the notice waits for the bundle's ack
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(sendNode).toHaveBeenCalledTimes(1)
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: GROUP, id: bundleNode.attrs.id!, class: 'message' }
		})
		const { bundle, notice, sharedMessageKeys } = await sending

		// upload goes to the group-history path
		expect(String(fetchUpload.mock.calls[0]?.[0])).toMatch(/^https:\/\/upload\.example\.test\/mms\/group-history\//)

		// bundle stanza: group direct fanout
		expect(bundleNode.attrs).toMatchObject({ to: GROUP, type: 'media', addressing_mode: 'lid', id: bundle.key.id })
		const tos = getBinaryNodeChildren(getBinaryNodeChild(bundleNode, 'participants'), 'to')
		expect(tos.map(t => t.attrs.jid).sort()).toEqual(['91111@lid', '92222@lid'])
		for (const to of tos) {
			expect(getBinaryNodeChild(to, 'enc')?.attrs).toMatchObject({ v: '2', type: 'msg', mediatype: 'group_history' })
		}

		const encs = getBinaryNodeChildren(bundleNode, 'enc')
		expect(encs).toHaveLength(1)
		expect(encs[0]!.attrs).toMatchObject({ v: '2', type: 'skmsg', mediatype: 'group_history' })
		expect(encs[0]!.content).toBeUndefined()
		expect(encryptGroupMessage).toHaveBeenCalledTimes(1) // only for the notice

		// one <message> per bundled message in the bundle's <reporting> node
		const reporting = getBinaryNodeChildren(bundleNode, 'reporting')
		expect(reporting).toHaveLength(1)
		const reported = getBinaryNodeChildren(reporting[0], 'message')
		expect(reported.map(m => m.attrs.id)).toEqual(['OLD2', 'OLD1'])
		expect(getBinaryNodeChild(reported[0], 'reporting_token')?.attrs.v).toBe('2')

		// the receiver gets the bundle, my other device gets it wrapped in deviceSentMessage
		const toReceiver = decodeEnc(
			getBinaryNodeChild(
				tos.find(t => t.attrs.jid === '92222@lid'),
				'enc'
			)
		)
		expect(toReceiver.messageHistoryBundle).toMatchObject({
			mimetype: 'application/protobuf',
			directPath: '/group-history-path',
			messageHistoryMetadata: { historyReceivers: [NEW_MEMBER] }
		})
		expect(Number(toReceiver.messageHistoryBundle?.messageHistoryMetadata?.messageCount)).toBe(2)
		expect(toReceiver.messageHistoryBundle?.mediaKey).toHaveLength(32)
		expect(Number(toReceiver.messageHistoryBundle?.messageHistoryMetadata?.oldestMessageTimestampInWindow)).toBe(
			now - 600
		)
		expect(toReceiver.messageContextInfo?.messageSecret).toHaveLength(32)
		const toMyDevice = decodeEnc(
			getBinaryNodeChild(
				tos.find(t => t.attrs.jid === '91111@lid'),
				'enc'
			)
		)
		expect(toMyDevice.deviceSentMessage?.destinationJid).toBe(GROUP)
		expect(toMyDevice.deviceSentMessage?.message?.messageHistoryBundle).toBeTruthy()

		// notice: normal sender key send to the group, hidden on decrypt failure
		const noticeNode = sendNode.mock.calls[1]![0]
		expect(noticeNode.attrs).toMatchObject({ to: GROUP, type: 'text', id: notice!.key.id })
		const skmsg = getBinaryNodeChildren(noticeNode, 'enc').find(e => e.attrs.type === 'skmsg')!
		expect(skmsg.attrs['decrypt-fail']).toBe('hide')
		const noticeMsg = decodeEnc(skmsg)
		expect(noticeMsg.messageHistoryNotice?.messageHistoryMetadata?.historyReceivers).toEqual([NEW_MEMBER])
		expect(Number(noticeMsg.messageHistoryNotice?.messageHistoryMetadata?.messageCount)).toBe(2)

		expect(sharedMessageKeys.map(k => k.id)).toEqual(['OLD2', 'OLD1'])
		expect(bundle.status).toBe(proto.WebMessageInfo.Status.SERVER_ACK)
	})

	it('adds an out-of-window pin, comments and the theme to the bundle', async () => {
		const pinned: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'PINNED', participant: OLD_MEMBER },
			message: { conversation: 'rules' },
			messageTimestamp: now - 60 * 24 * 3600
		}
		const comment: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'COMMENT', participant: OLD_MEMBER },
			message: { conversation: 'nice' },
			messageTimestamp: now - 200,
			commentMetadata: { commentParentKey: { id: 'OLD1' } }
		}
		const orphanComment: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'ORPHAN', participant: OLD_MEMBER },
			message: { conversation: 'on a message not in the bundle' },
			messageTimestamp: now - 200,
			commentMetadata: { commentParentKey: { id: 'NOT_SHARED' } }
		}
		const theme: WAMessage = { key: { remoteJid: GROUP, fromMe: true, id: 'THEME' }, messageTimestamp: now - 900 }
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, {
			sendNotice: false,
			pinnedMessages: [pinned],
			commentMessages: [comment, orphanComment],
			themeMessage: theme
		})
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: GROUP, id: bundleNode.attrs.id!, class: 'message' }
		})
		const { bundle } = await sending

		const uploaded = uploads[0]!
		const bundled = await decryptBundle(uploaded, bundle.message!.messageHistoryBundle!.mediaKey!)
		expect(bundled.messages.map(m => m.key?.id)).toEqual(['OLD2', 'OLD1'])
		expect(bundled.outOfWindowPinnedMessages?.map(m => m.key?.id)).toEqual(['PINNED'])
		expect(bundled.commentMessages?.map(m => m.key?.id)).toEqual(['COMMENT'])
		expect(bundled.themeMessage?.key?.id).toBe('THEME')
		expect(Number(bundle.message!.messageHistoryBundle!.messageHistoryMetadata!.messageCount)).toBe(2)
		// WAWebGroupHistoryReportingTokenGenerator covers messages, lists, comments and pins, not the theme
		const reporting = getBinaryNodeChild(bundleNode, 'reporting')
		expect(getBinaryNodeChildren(reporting, 'message').map(m => m.attrs.id)).toEqual([
			'OLD2',
			'OLD1',
			'COMMENT',
			'PINNED'
		])
	})

	it('keeps a comment on an out-of-window pin and caps the time window at 30 days', async () => {
		const pinned: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'PINNED', participant: OLD_MEMBER },
			message: { conversation: 'rules' },
			messageTimestamp: now - 60 * 24 * 3600
		}
		const onPin: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'ON_PIN', participant: OLD_MEMBER },
			message: { conversation: 'agreed' },
			messageTimestamp: now - 200,
			commentMetadata: { commentParentKey: { id: 'PINNED', fromMe: false, participant: OLD_MEMBER } }
		}
		const tooOld: WAMessage = {
			...history[0]!,
			key: { ...history[0]!.key, id: 'OLD31' },
			messageTimestamp: now - 31 * 24 * 3600
		}
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], [...history, tooOld], {
			sendNotice: false,
			timeLimitSeconds: 60 * 24 * 3600,
			pinnedMessages: [pinned],
			commentMessages: [onPin]
		})
		await waitForFirstSend()
		ackBundle(sock, sendNode.mock.calls[0]![0])
		const { bundle, sharedMessageKeys } = await sending

		expect(sharedMessageKeys.map(k => k.id)).toEqual(['OLD2', 'OLD1'])
		const bundled = await decryptBundle(uploads[0]!, bundle.message!.messageHistoryBundle!.mediaKey!)
		expect(bundled.outOfWindowPinnedMessages?.map(m => m.key?.id)).toEqual(['PINNED'])
		expect(bundled.commentMessages?.map(m => m.key?.id)).toEqual(['ON_PIN'])
	})

	it('accepts per-recipient patches in the declared flat shape', async () => {
		const patched = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			patchMessageBeforeSending: (msg, jids) => (jids || []).map(recipientJid => ({ ...msg, recipientJid }))
		})
		await seedDevices(patched)
		const sending = patched.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		ackBundle(patched, sendNode.mock.calls[0]![0])
		const { bundle } = await sending
		// without the notice the ack is not awaited, so the bundle stays pending
		expect(bundle.status).toBe(proto.WebMessageInfo.Status.PENDING)

		const tos = getBinaryNodeChildren(getBinaryNodeChild(sendNode.mock.calls[0]![0], 'participants'), 'to')
		const toReceiver = decodeEnc(
			getBinaryNodeChild(
				tos.find(t => t.attrs.jid === '92222@lid'),
				'enc'
			)
		)
		expect(toReceiver.messageHistoryBundle?.directPath).toBe('/group-history-path')
	})

	it('fails when a receiver left the group before the bundle was sent', async () => {
		groupMetadata.mockImplementationOnce(async () => fullRoster)
		groupMetadata.mockImplementationOnce(async () => ({
			...fullRoster,
			participants: fullRoster.participants.filter(p => p.id !== NEW_MEMBER)
		}))
		await expect(
			sock.sendGroupHistory(GROUP, [NEW_MEMBER, OLD_MEMBER], history, { sendNotice: false })
		).rejects.toThrow(/no longer participants/)
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('checks receivers against the live roster even when the group metadata is cached', async () => {
		const cached = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			cachedGroupMetadata: async () => fullRoster as never
		})
		await seedDevices(cached)
		groupMetadata.mockImplementationOnce(async () => ({
			...fullRoster,
			participants: fullRoster.participants.filter(p => p.id !== NEW_MEMBER)
		}))
		await expect(cached.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })).rejects.toThrow(
			/no longer participants/
		)
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('reads the live roster when the cache does not know a receiver yet', async () => {
		const stale = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			cachedGroupMetadata: async () =>
				({ ...fullRoster, participants: fullRoster.participants.filter(p => p.id !== NEW_MEMBER) }) as never
		})
		await seedDevices(stale)
		const sending = stale.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		ackBundle(stale, sendNode.mock.calls[0]![0])
		const { bundle } = await sending
		expect(bundle.message?.messageHistoryBundle?.messageHistoryMetadata?.historyReceivers).toEqual([NEW_MEMBER])
	})

	it('leaves out comments whose disappearing timer has run out', async () => {
		const comment = (id: string, extra: Partial<WAMessage>): WAMessage => ({
			key: { remoteJid: GROUP, fromMe: false, id, participant: OLD_MEMBER },
			message: { conversation: id },
			messageTimestamp: now - 2 * 24 * 3600,
			commentMetadata: { commentParentKey: { id: 'OLD1' } },
			...extra
		})
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, {
			sendNotice: false,
			commentMessages: [comment('EXPIRED', { ephemeralDuration: 24 * 3600 }), comment('KEPT', {})]
		})
		await waitForFirstSend()
		ackBundle(sock, sendNode.mock.calls[0]![0])
		const { bundle } = await sending
		const bundled = await decryptBundle(uploads[0]!, bundle.message!.messageHistoryBundle!.mediaKey!)
		expect(bundled.commentMessages?.map(m => m.key?.id)).toEqual(['KEPT'])
	})

	it('leaves out a comment whose parent names another author', async () => {
		const comment = (id: string, parentParticipant?: string): WAMessage => ({
			key: { remoteJid: GROUP, fromMe: false, id, participant: OLD_MEMBER },
			message: { conversation: id },
			messageTimestamp: now - 200,
			commentMetadata: {
				commentParentKey: {
					id: 'OLD1',
					...(parentParticipant ? { fromMe: false, participant: parentParticipant } : {})
				}
			}
		})
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, {
			sendNotice: false,
			commentMessages: [comment('ID_ONLY'), comment('RIGHT', OLD_MEMBER), comment('WRONG', '99999@lid')]
		})
		await waitForFirstSend()
		ackBundle(sock, sendNode.mock.calls[0]![0])
		const { bundle } = await sending
		const bundled = await decryptBundle(uploads[0]!, bundle.message!.messageHistoryBundle!.mediaKey!)
		expect(bundled.commentMessages?.map(m => m.key?.id)).toEqual(['ID_ONLY', 'RIGHT'])
	})

	it('refuses a bundle with more records than receivers decode, before uploading', async () => {
		const comments = Array.from(
			{ length: 5_000 },
			(_, i): WAMessage => ({
				key: { remoteJid: GROUP, fromMe: false, id: `C${i}`, participant: OLD_MEMBER },
				messageTimestamp: now - 200,
				commentMetadata: { commentParentKey: { id: 'OLD1' } }
			})
		)
		await expect(
			sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false, commentMessages: comments })
		).rejects.toThrow(/too many records/)
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it('refuses an upload that returns no direct path', async () => {
		fetchUpload.mockImplementation(async (_, init) => {
			uploads.push(await readUpload(init?.body))
			return Response.json({ url: 'https://x' })
		})
		await expect(sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })).rejects.toThrow(
			/no direct path/
		)
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('rejects a timeLimitSeconds that is not a positive number', async () => {
		await expect(sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { timeLimitSeconds: NaN })).rejects.toThrow(
			/timeLimitSeconds/
		)
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it('leaves out a theme message from another chat', async () => {
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, {
			sendNotice: false,
			themeMessage: { key: { remoteJid: '999@g.us', fromMe: true, id: 'THEME' }, messageTimestamp: now - 900 }
		})
		await waitForFirstSend()
		ackBundle(sock, sendNode.mock.calls[0]![0])
		const { bundle } = await sending
		const bundled = await decryptBundle(uploads[0]!, bundle.message!.messageHistoryBundle!.mediaKey!)
		expect(bundled.themeMessage).toBeUndefined()
	})

	it('does not send the notice when the server rejects the bundle', async () => {
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history)
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: GROUP, id: bundleNode.attrs.id!, class: 'message', error: '479' }
		})
		await expect(sending).rejects.toThrow(/rejected/)
		expect(sendNode).toHaveBeenCalledTimes(1)
	})

	it('returns the delivered bundle with noticeError when the notice fails', async () => {
		sendNode.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('socket closed'))
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history)
		await waitForFirstSend()
		ackBundle(sock, sendNode.mock.calls[0]![0])
		const result = await sending
		expect(result.bundle.key.id).toBe(sendNode.mock.calls[0]![0].attrs.id)
		expect(result.sharedMessageKeys.map(k => k.id)).toEqual(['OLD2', 'OLD1'])
		expect(result.notice).toBeUndefined()
		expect(result.noticeError?.message).toBe('socket closed')
	})

	it('still sends the bundle to the receivers when none of my other devices can be encrypted for', async () => {
		unencryptable.add('91111@lid')
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		ackBundle(sock, bundleNode)
		await sending
		const tos = getBinaryNodeChildren(getBinaryNodeChild(bundleNode, 'participants'), 'to')
		expect(tos.map(t => t.attrs.jid)).toEqual(['92222@lid'])
	})

	it('sends one copy to my other devices when I am a receiver myself', async () => {
		const sending = sock.sendGroupHistory(GROUP, [ME_LID, NEW_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		ackBundle(sock, bundleNode)
		await sending
		const tos = getBinaryNodeChildren(getBinaryNodeChild(bundleNode, 'participants'), 'to')
		expect(tos.map(t => t.attrs.jid)).toEqual(['91111@lid', '92222@lid'])
	})

	it('fails when a receiver has no device to deliver to', async () => {
		await sock.userDevicesCache.set('92222@lid', [])
		await expect(sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })).rejects.toThrow(
			/every receiver/
		)
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('resends a bundle on retry only pairwise to a receiver, never to the group', async () => {
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
		ackBundle(sock, bundleNode)
		const { bundle } = await sending
		stored.set(bundle.key.id!, bundle.message!)
		sendNode.mockClear()
		encryptGroupMessage.mockClear()

		// a retry with a key bundle, so the resend does not fetch sessions from the server
		const retry = (from: string) =>
			sock.ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { from: GROUP, participant: from, id: bundle.key.id!, type: 'retry' },
				content: [
					{ tag: 'retry', attrs: { count: '1', id: bundle.key.id!, t: String(now), v: '1' } },
					{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 7]) },
					{
						tag: 'keys',
						attrs: {},
						content: [
							{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
							{ tag: 'identity', attrs: {}, content: Buffer.alloc(32, 1) },
							{
								tag: 'skey',
								attrs: {},
								content: [
									{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
									{ tag: 'value', attrs: {}, content: Buffer.alloc(32, 2) },
									{ tag: 'signature', attrs: {}, content: Buffer.alloc(64, 3) }
								]
							}
						]
					}
				]
			})

		retry(OLD_MEMBER)
		await waitFor(() => sendNode.mock.calls.some(([node]) => node.tag === 'ack'))
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(sendNode.mock.calls.filter(([node]) => node.tag === 'message')).toHaveLength(0)

		sendNode.mockClear()
		retry(NEW_MEMBER)
		await waitFor(() => sendNode.mock.calls.some(([node]) => node.tag === 'message'))
		const resent = sendNode.mock.calls.map(([node]) => node).filter(node => node.tag === 'message')
		expect(resent).toHaveLength(1)
		expect(encryptGroupMessage).not.toHaveBeenCalled()
		const enc = getBinaryNodeChild(resent[0], 'enc')
		expect(decodeEnc(enc).messageHistoryBundle?.directPath).toBe('/group-history-path')
		expect(getBinaryNodeChildren(resent[0], 'enc').some(e => e.attrs.type === 'skmsg')).toBe(false)
	})

	it('rejects receivers that are not in the group', async () => {
		await expect(sock.sendGroupHistory(GROUP, ['77777@lid'], history, { sendNotice: false })).rejects.toThrow(
			/none of the receivers is a participant/
		)
	})

	it('rejects when nothing can be shared', async () => {
		await expect(
			sock.sendGroupHistory(GROUP, [NEW_MEMBER], [{ ...history[0]!, messageTimestamp: now - 40 * 24 * 3600 }])
		).rejects.toThrow(/none of the messages/)
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	describe('phone numbers and LIDs with the same digits', () => {
		afterEach(() => {
			groupMetadata.mockImplementation(async () => fullRoster)
		})

		const send = async (receivers: string[]) => {
			const sending = sock.sendGroupHistory(GROUP, receivers, history, { sendNotice: false })
			// surface a rejection instead of waiting for a send that never happens
			await Promise.race([waitForFirstSend(), sending])
			const bundleNode = sendNode.mock.calls[0]![0]
			ackBundle(sock, bundleNode)
			return { bundleNode, result: await sending }
		}

		const contents = (bundleNode: BinaryNode) =>
			getBinaryNodeChildren(getBinaryNodeChild(bundleNode, 'participants'), 'to').map(to => ({
				jid: to.attrs.jid,
				message: decodeEnc(getBinaryNodeChild(to, 'enc'))
			}))

		it('sends the bundle, not my device copy, to a receiver whose LID has the digits of my phone number', async () => {
			const collider = '11111@lid'
			groupMetadata.mockImplementation(async () => ({
				...fullRoster,
				participants: [...fullRoster.participants, { id: collider }]
			}))
			await sock.userDevicesCache.set(collider, [{ user: '11111', server: 'lid', device: 0 }])

			const { bundleNode } = await send([collider])
			const sent = contents(bundleNode)
			expect(sent.map(s => s.jid).sort()).toEqual(['11111@lid', '91111@lid'])
			const receiver = sent.find(s => s.jid === collider)!.message
			expect(receiver.deviceSentMessage).toBeFalsy()
			expect(receiver.messageHistoryBundle).toBeTruthy()
			expect(sent.find(s => s.jid === '91111@lid')!.message.deviceSentMessage?.destinationJid).toBe(GROUP)
		})

		it('fails when such a receiver has no device to deliver to', async () => {
			const collider = '11111@lid'
			groupMetadata.mockImplementation(async () => ({
				...fullRoster,
				participants: [...fullRoster.participants, { id: collider }]
			}))
			await sock.userDevicesCache.set(collider, [])

			await expect(sock.sendGroupHistory(GROUP, [collider], history, { sendNotice: false })).rejects.toThrow(
				/every receiver/
			)
			expect(sendNode).not.toHaveBeenCalled()
		})

		it('resolves a phone number to its participant even when an earlier LID has the same digits', async () => {
			const collider = '22222@lid'
			groupMetadata.mockImplementation(async () => ({
				...fullRoster,
				participants: [{ id: collider }, ...fullRoster.participants]
			}))
			await sock.userDevicesCache.set(collider, [{ user: '22222', server: 'lid', device: 0 }])

			const { bundleNode, result } = await send(['22222@s.whatsapp.net'])
			expect(
				contents(bundleNode)
					.map(s => s.jid)
					.sort()
			).toEqual(['91111@lid', '92222@lid'])
			expect(result.bundle.message?.messageHistoryBundle?.messageHistoryMetadata?.historyReceivers).toEqual([
				NEW_MEMBER
			])
		})

		it('does not treat a LID as a participant because another participant has that phone number', async () => {
			await expect(sock.sendGroupHistory(GROUP, ['22222@lid'], history, { sendNotice: false })).rejects.toThrow(
				/none of the receivers/
			)
			expect(sendNode).not.toHaveBeenCalled()
		})

		it.each([NEW_MEMBER, '22222@lid'])(
			'requires a delivered device for each receiver with overlapping digits (fails for %s)',
			async failed => {
				const collider = '22222@lid'
				groupMetadata.mockImplementation(async () => ({
					...fullRoster,
					participants: [...fullRoster.participants, { id: collider }]
				}))
				await sock.userDevicesCache.set(collider, [{ user: '22222', server: 'lid', device: 0 }])
				unencryptable.add(failed)

				await expect(
					sock.sendGroupHistory(GROUP, [NEW_MEMBER, collider], history, { sendNotice: false })
				).rejects.toThrow(/every receiver/)
				expect(sendNode).not.toHaveBeenCalled()
			}
		)

		it('delivers to a receiver whose only device is hosted', async () => {
			await sock.userDevicesCache.set(NEW_MEMBER, [{ user: '92222', server: 'hosted.lid', device: 99 }])

			const { bundleNode } = await send([NEW_MEMBER])
			const receiver = contents(bundleNode).find(s => s.jid === '92222:99@hosted.lid')
			expect(receiver?.message.messageHistoryBundle).toBeTruthy()
		})

		it('wraps the bundle as a device copy for my hosted device', async () => {
			await sock.userDevicesCache.set('91111@lid', [
				{ user: '91111', server: 'lid', device: 1 },
				{ user: '91111', server: 'hosted.lid', device: 99 }
			])

			const { bundleNode } = await send([NEW_MEMBER])
			const mine = contents(bundleNode).find(s => s.jid === '91111:99@hosted.lid')
			expect(mine?.message.deviceSentMessage?.destinationJid).toBe(GROUP)
		})

		it('sends the bundle to a phone number receiver whose digits match my LID', async () => {
			const collider = '91111@s.whatsapp.net'
			groupMetadata.mockImplementation(async () => ({
				...fullRoster,
				addressingMode: 'pn',
				participants: [{ id: '11111@s.whatsapp.net', admin: 'admin' }, { id: collider }]
			}))
			await sock.userDevicesCache.set(collider, [{ user: '91111', server: 's.whatsapp.net', device: 0 }])
			await sock.userDevicesCache.set('11111@s.whatsapp.net', [
				{ user: '11111', server: 's.whatsapp.net', device: 0 },
				{ user: '11111', server: 's.whatsapp.net', device: 1 }
			])

			const { bundleNode } = await send([collider])
			const sent = contents(bundleNode)
			expect(sent.map(s => s.jid).sort()).toEqual(['11111@s.whatsapp.net', collider])
			const receiver = sent.find(s => s.jid === collider)!.message
			expect(receiver.deviceSentMessage).toBeFalsy()
			expect(receiver.messageHistoryBundle).toBeTruthy()
			expect(sent.find(s => s.jid === '11111@s.whatsapp.net')!.message.deviceSentMessage?.destinationJid).toBe(GROUP)
		})
	})
})
