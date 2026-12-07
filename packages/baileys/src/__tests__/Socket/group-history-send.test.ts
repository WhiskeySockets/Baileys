import { jest } from '@jest/globals'
import { createDecipheriv } from 'node:crypto'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type { MediaConnInfo, WAMessage } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const ME = '11111:1@s.whatsapp.net'
const ME_LID = '91111:1@lid'
const GROUP = '120363000000000000@g.us'
const NEW_MEMBER = '92222@lid'
const OLD_MEMBER = '93333@lid'
const keyData = new Map<string, unknown>()
const uploads: Buffer[] = []
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const encryptGroupMessage = jest.fn(async ({ data }: { data: Uint8Array }) => ({
	ciphertext: data,
	senderKeyDistributionMessage: Buffer.from('skdm')
}))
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
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(
						ids.filter(id => keyData.has(`${type}/${id}`)).map(id => [id, keyData.get(`${type}/${id}`)])
					),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, values] of Object.entries(data)) {
						for (const [id, value] of Object.entries(values)) {
							if (value === null) keyData.delete(`${type}/${id}`)
							else keyData.set(`${type}/${id}`, value)
						}
					}
				}
			}
		},
		groupMetadata: async () => ({
			id: GROUP,
			addressingMode: 'lid',
			participants: [
				{ id: '91111@lid', admin: 'admin' },
				{ id: NEW_MEMBER, phoneNumber: '22222@s.whatsapp.net' },
				{ id: OLD_MEMBER }
			]
		}),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler: () => {},
		registerConnectionEndHandler: () => {},
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { decodeGroupHistory, decompressGroupHistory } = await import('../../Utils/group-history')
const { getMediaKeys } = await import('../../Utils/messages-media')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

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

const decodeEnc = (enc: BinaryNode | undefined) => proto.Message.decode(unpadRandomMax16(enc!.content as Uint8Array))

describe('sendGroupHistory', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		// uploads go through fetch (instead of node:http) on non-Node runtimes
		originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
		Object.defineProperty(process.versions, 'bun', { value: 'test-runtime', configurable: true })
		fetchUpload = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			// read the body before answering, as a real upload does; the encrypted file is deleted afterwards
			uploads.push(await readUpload(init?.body))
			return Response.json({ direct_path: '/group-history-path', url: 'https://x' })
		})
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('92222', [{ user: '92222', server: 'lid', device: 0 }])
		await sock.userDevicesCache.set('93333', [{ user: '93333', server: 'lid', device: 0 }])
		await sock.userDevicesCache.set('91111', [
			{ user: '91111', server: 'lid', device: 0 },
			{ user: '91111', server: 'lid', device: 1 }
		])
	})

	afterEach(() => {
		keyData.clear()
		uploads.length = 0
		jest.resetAllMocks()
		jest.restoreAllMocks()
		if (originalBunDescriptor) {
			Object.defineProperty(process.versions, 'bun', originalBunDescriptor)
		} else {
			delete (process.versions as { bun?: string }).bun
		}
	})

	it('sends the bundle only to the receivers and my other devices, then the notice to the group', async () => {
		const sending = sock.sendGroupHistory(GROUP, ['22222@s.whatsapp.net'], history)
		await waitForFirstSend()
		const bundleNode = sendNode.mock.calls[0]![0]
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
		expect(Number(toReceiver.messageHistoryBundle?.messageHistoryMetadata?.oldestMessageTimestamp)).toBe(now - 600)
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
	})

	it('does not send the history twice to the same member, unless asked to', async () => {
		keyData.set(`group-history/${GROUP}`, { receivers: { [NEW_MEMBER]: { state: 'notice_sent', t: 1 } } })
		await expect(sock.sendGroupHistory(GROUP, [NEW_MEMBER], history)).rejects.toThrow(/already got the group history/)
		expect(fetchUpload).not.toHaveBeenCalled()

		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER, OLD_MEMBER], history, { sendNotice: false })
		await waitForFirstSend()
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: GROUP, id: sendNode.mock.calls[0]![0].attrs.id!, class: 'message' }
		})
		const { skippedReceivers } = await sending
		expect(skippedReceivers).toEqual([NEW_MEMBER])
		expect(keyData.get(`group-history/${GROUP}`)).toMatchObject({
			receivers: { [NEW_MEMBER]: { state: 'notice_sent' }, [OLD_MEMBER]: { state: 'history_sent' } }
		})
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
		const theme: WAMessage = { key: { remoteJid: GROUP, fromMe: true, id: 'THEME' }, messageTimestamp: now - 900 }
		const sending = sock.sendGroupHistory(GROUP, [NEW_MEMBER], history, {
			sendNotice: false,
			pinnedMessages: [pinned],
			commentMessages: [comment],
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
})
