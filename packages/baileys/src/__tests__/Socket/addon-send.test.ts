import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AnyMessageContent, WAMessage, WAMessageKey } from '../../Types'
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { sha256 } = await import('../../Utils/crypto')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { decryptMessageAddon } = await import('../../Utils/message-addon')
const { cleanMessage } = await import('../../Utils/process-message')
const { decodeBinaryNode } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const CONTACT = '5550001111@s.whatsapp.net'
const ME_LID = '100000000000009@lid'
const CONTACT_LID = '100000000000001@lid'

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const secret = randomBytes(32)
const parentKey: WAMessageKey = { remoteJid: CONTACT, fromMe: false, id: '3EB0A1B2C3D4E5F60718' }

type Options = {
	content: AnyMessageContent
	to?: string
	meLid?: string
	mapped?: boolean
	/** the chat the app's `getMessage` has the parent under */
	storedUnder?: string
	/** resend the stored message, as a retry does */
	relayAgain?: boolean
	scheduledTimestamp?: Date
	/** runs while the send waits for the app's `getMessage` */
	onGetMessage?: () => void
}

/** Sends `content` to CONTACT and returns the stanza, the encrypted message and the returned message */
const send = async ({
	content,
	to = CONTACT,
	meLid = ME_LID,
	mapped = true,
	storedUnder = CONTACT,
	relayAgain,
	scheduledTimestamp,
	onGetMessage
}: Options) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, name: 'Me', lid: meLid || undefined }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const token = { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, token],
		[`tctoken:${CONTACT}`, token]
	])
	const devices = new Map<string, unknown>([
		['5550001111@s.whatsapp.net', [{ user: '5550001111', server: 's.whatsapp.net', device: 0 }]],
		['100000000000001@lid', [{ user: '100000000000001', server: 'lid', device: 0 }]],
		['5511999999999@s.whatsapp.net', []],
		['100000000000009@lid', []]
	])
	const plaintexts: Uint8Array[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		getMessage: async key => {
			onGetMessage?.()
			return key.id === parentKey.id && key.remoteJid === storedUnder
				? { messageContextInfo: { messageSecret: secret } }
				: undefined
		},
		auth: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) store.set(`${type}:${id}`, value)
					}
				}
			} as never
		},
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		makeSignalRepository: (auth, logger) => {
			// no USync, which nobody answers here
			const repository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => undefined)
			return {
				...repository,
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ data }: { data: Uint8Array }) => {
					plaintexts.push(data)
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			}
		}
	})
	const ws = sock.ws as unknown as FakeSocketClient
	if (mapped) {
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT }])
	}

	try {
		const sent = (await sock.sendMessage(to, content, { messageId: 'MSG_1', scheduledTimestamp })) as WAMessage
		if (relayAgain) {
			ws.sent = []
			await sock.relayMessage(to, sent.message!, { messageId: 'MSG_1' })
		}

		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'MSG_1')!
		expect(stanza).toBeDefined()
		const message = proto.Message.decode(unpadRandomMax16(plaintexts.at(-1)!))
		return { stanza, message, sent }
	} finally {
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

const children = (stanza: BinaryNode, tag: string): BinaryNode[] =>
	Array.isArray(stanza.content)
		? stanza.content.flatMap(node => [...(node.tag === tag ? [node] : []), ...children(node, tag)])
		: []

/** Decrypts what we sent, as the contact who wrote the poll or event does */
const decryptAsContact = (message: proto.IMessage, from: string, me: { id: string; lid?: string }) =>
	decryptMessageAddon(
		{ key: { remoteJid: from, fromMe: false, id: 'MSG_1' }, message: withTarget(message, from) },
		{ me, getParent: async () => ({ messageSecret: secret }) }
	)

/** `cleanMessage` turns the target key around: the contact's poll is their own message */
const withTarget = (message: proto.IMessage, from: string): proto.IMessage => {
	const target = { remoteJid: from, fromMe: true, id: parentKey.id }
	return message.pollUpdateMessage
		? { pollUpdateMessage: { ...message.pollUpdateMessage, pollCreationMessageKey: target } }
		: { encEventResponseMessage: { ...message.encEventResponseMessage, eventCreationMessageKey: target } }
}

describe('poll votes', () => {
	it('sends an encrypted vote the poll creator can read', async () => {
		const { stanza, message } = await send({ content: { pollVote: { key: parentKey, selectedOptions: ['Pizza'] } } })

		expect(stanza.attrs.type).toBe('poll')
		expect(stanza.attrs.edit).toBeUndefined()
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ polltype: 'vote', content_type: 'add_on' }])
		expect(children(stanza, 'enc').map(node => node.attrs['decrypt-fail'])).toEqual(['hide'])
		expect(message.pollUpdateMessage?.pollCreationMessageKey).toMatchObject(parentKey)
		expect(Number(message.pollUpdateMessage?.senderTimestampMs)).toBeGreaterThan(0)

		const result = await decryptAsContact(message, ME_LID, { id: CONTACT, lid: CONTACT_LID })
		expect(result).toMatchObject({
			ok: true,
			kind: 'pollVote',
			usedJids: { original: CONTACT_LID, addon: ME_LID },
			message: { selectedOptions: [Uint8Array.from(sha256(Buffer.from('Pizza')))] }
		})
	})

	it('uses phone numbers for both sides when one of the LIDs is unknown', async () => {
		const vote = { pollVote: { key: parentKey, selectedOptions: ['Pizza'] } }
		for (const options of [{ mapped: false }, { meLid: '' }]) {
			const { message } = await send({ content: vote, ...options })
			const result = await decryptAsContact(message, '5511999999999@s.whatsapp.net', { id: CONTACT })
			expect(result).toMatchObject({
				ok: true,
				usedJids: { original: CONTACT, addon: '5511999999999@s.whatsapp.net' }
			})
		}
	})

	it('finds a poll stored under the other form of the chat', async () => {
		const { message } = await send({
			content: { pollVote: { key: parentKey, selectedOptions: [] } },
			storedUnder: CONTACT_LID
		})
		const result = await decryptAsContact(message, ME_LID, { id: CONTACT, lid: CONTACT_LID })
		expect(result).toMatchObject({ ok: true, message: { selectedOptions: [] } })
	})

	it('keeps the vote markers when the stored message is resent', async () => {
		const { stanza } = await send({
			content: { pollVote: { key: parentKey, selectedOptions: ['Pizza'] } },
			relayAgain: true
		})
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ polltype: 'vote', content_type: 'add_on' }])
	})

	it.each([
		[
			'a poll from another chat',
			{ key: { ...parentKey, remoteJid: '5550002222@s.whatsapp.net' }, selectedOptions: [] }
		],
		[
			'a group poll in an individual chat',
			{ key: { ...parentKey, remoteJid: '1203630001@g.us' }, selectedOptions: [] }
		],
		['an unknown poll', { key: { ...parentKey, id: 'OTHER' }, selectedOptions: [] }],
		['a short secret', { key: parentKey, selectedOptions: [], messageSecret: randomBytes(16) }],
		['an empty option name', { key: parentKey, selectedOptions: [''] }],
		['a hash of the wrong size', { key: parentKey, selectedOptions: [randomBytes(16)] }]
	])('rejects %s', async (_, pollVote) => {
		await expect(send({ content: { pollVote } })).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})

describe('group polls', () => {
	const group = '120363000000000001@g.us'

	it('needs the participant who sent the poll', async () => {
		const pollVote = { key: { ...parentKey, remoteJid: group }, selectedOptions: [], messageSecret: secret }
		await expect(send({ to: group, content: { pollVote } })).rejects.toThrow('requires the participant')
	})
})

describe('event responses', () => {
	it('sends an encrypted answer the event creator can read', async () => {
		const { stanza, message } = await send({
			content: { eventResponse: { key: parentKey, response: 'going', extraGuestCount: 2 } }
		})

		expect(stanza.attrs.type).toBe('event')
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ event_type: 'response' }])
		expect(children(stanza, 'enc').map(node => node.attrs['decrypt-fail'])).toEqual(['hide'])

		const result = await decryptAsContact(message, ME_LID, { id: CONTACT, lid: CONTACT_LID })
		expect(result).toMatchObject({
			ok: true,
			kind: 'eventResponse',
			message: { response: proto.Message.EventResponseMessage.EventResponseType.GOING, extraGuestCount: 2 }
		})
	})

	it.each([
		['an unknown answer', { key: parentKey, response: 'later' as 'maybe' }],
		['a negative guest count', { key: parentKey, response: 'going' as const, extraGuestCount: -1 }]
	])('rejects %s', async (_, eventResponse) => {
		await expect(send({ content: { eventResponse } })).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})

describe('keep in chat', () => {
	it.each([
		['keep', false, proto.KeepType.KEEP_FOR_ALL, undefined],
		['keep', true, proto.KeepType.KEEP_FOR_ALL, undefined],
		['unkeep', false, proto.KeepType.UNDO_KEEP_FOR_ALL, undefined],
		['unkeep', true, proto.KeepType.UNDO_KEEP_FOR_ALL, '7']
	])('sends %s with fromMe %s', async (action, fromMe, keepType, edit) => {
		const key = { ...parentKey, fromMe }
		const { stanza, message } = await send({
			content: (action === 'keep' ? { keep: key } : { unkeep: key }) as AnyMessageContent
		})

		expect(stanza.attrs.type).toBe('text')
		expect(stanza.attrs.edit).toBe(edit)
		expect(children(stanza, 'enc').map(node => node.attrs['decrypt-fail'])).toEqual(['hide'])
		expect(message.keepInChatMessage).toMatchObject({ key, keepType })
		expect(Number(message.keepInChatMessage?.timestampMs)).toBeGreaterThan(0)
	})

	it('rejects a message from another chat', async () => {
		await expect(
			send({ content: { keep: { ...parentKey, remoteJid: '5550002222@s.whatsapp.net' } } })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('accepts the other address of the chat, and rejects the address of someone else', async () => {
		const { message } = await send({ to: CONTACT_LID, content: { keep: parentKey } })
		expect(message.keepInChatMessage?.key?.id).toBe(parentKey.id)

		await expect(
			send({ to: CONTACT_LID, content: { keep: { ...parentKey, remoteJid: '5550002222@s.whatsapp.net' } } })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})

describe('event reminders', () => {
	const event = { name: 'Team sync', startDate: new Date('2027-01-10T15:00:00Z') }

	it('sets the reminder fields only when asked', async () => {
		const { message } = await send({ content: { event: { ...event, reminderOffsetSec: 900 } } })
		expect(message.eventMessage?.hasReminder).toBe(true)
		expect(Number(message.eventMessage?.reminderOffsetSec)).toBe(900)

		const { message: plain } = await send({ content: { event } })
		expect(plain.eventMessage?.hasReminder).toBeFalsy()
	})

	it('rejects a negative offset', async () => {
		await expect(send({ content: { event: { ...event, reminderOffsetSec: -1 } } })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('floors event endTime to whole seconds', async () => {
		const startDate = new Date('2027-01-10T15:00:00.789Z')
		const endDate = new Date('2027-01-10T16:30:00.456Z')
		const { stanza, message, sent } = await send({ content: { event: { name: 'Team sync', startDate, endDate } } })
		expect(stanza.attrs.type).toBe('event')
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ event_type: 'creation' }])
		expect(Number(message.eventMessage?.startTime)).toBe(Math.floor(startDate.getTime() / 1000))
		expect(Number(message.eventMessage?.endTime)).toBe(Math.floor(endDate.getTime() / 1000))
		expect(Number.isInteger(Number(sent?.message?.eventMessage?.endTime))).toBe(true)
	})
})

describe('event edit and cancel', () => {
	const ownEventKey: WAMessageKey = { remoteJid: CONTACT, fromMe: true, id: 'EVT-OWN' }
	const startDate = new Date('2027-01-10T15:00:00.500Z')
	const endDate = new Date('2027-01-10T16:00:00.900Z')

	it('sends an encrypted EVENT_EDIT stanza that recipients can decrypt', async () => {
		const { stanza, message } = await send({
			content: {
				eventEdit: {
					key: ownEventKey,
					name: 'Team sync (moved)',
					description: 'New room',
					startDate,
					endDate,
					location: { degreesLatitude: 1, degreesLongitude: 2, name: 'Room B' },
					joinLink: 'https://call.whatsapp.com/video/abc',
					extraGuestsAllowed: true,
					reminderOffsetSec: 600,
					messageSecret: secret
				}
			}
		})

		expect(stanza.attrs.type).toBe('event')
		expect(stanza.attrs.edit).toBe('1')
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ event_type: 'edit' }])
		expect(children(stanza, 'enc').map(node => node.attrs['decrypt-fail'])).toEqual(['hide'])
		expect(message.secretEncryptedMessage?.secretEncType).toBe(
			proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
		)

		const received: WAMessage = { key: { remoteJid: ME_LID, fromMe: false, id: 'EDIT-1' }, message }
		cleanMessage(received, CONTACT, CONTACT_LID)
		const result = await decryptMessageAddon(received, {
			me: { id: CONTACT, lid: CONTACT_LID },
			getParent: async () => ({ messageSecret: secret })
		})
		expect(result).toMatchObject({
			ok: true,
			kind: 'eventEdit',
			message: {
				protocolMessage: {
					key: { remoteJid: CONTACT, fromMe: true, id: 'EVT-OWN' },
					type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
					editedMessage: {
						eventMessage: {
							name: 'Team sync (moved)',
							description: 'New room',
							isCanceled: false,
							joinLink: 'https://call.whatsapp.com/video/abc',
							extraGuestsAllowed: true,
							hasReminder: true
						}
					}
				}
			}
		})
		const edited =
			result.ok && result.kind === 'eventEdit' ? result.message.protocolMessage?.editedMessage?.eventMessage : undefined
		expect(Number(edited?.startTime)).toBe(Math.floor(startDate.getTime() / 1000))
		expect(Number(edited?.endTime)).toBe(Math.floor(endDate.getTime() / 1000))
		expect(Number(edited?.reminderOffsetSec)).toBe(600)
	})

	it('cancels an event by sending EVENT_EDIT with isCanceled true and keeps markers on resend', async () => {
		const { stanza, message } = await send({
			relayAgain: true,
			content: {
				eventEdit: {
					key: ownEventKey,
					name: 'Team sync',
					startDate,
					isCancelled: true,
					messageSecret: secret
				}
			}
		})

		expect(stanza.attrs.type).toBe('event')
		expect(stanza.attrs.edit).toBe('1')
		expect(children(stanza, 'meta').map(node => node.attrs)).toEqual([{ event_type: 'edit' }])
		expect(children(stanza, 'enc').map(node => node.attrs['decrypt-fail'])).toEqual(['hide'])

		const received: WAMessage = { key: { remoteJid: ME_LID, fromMe: false, id: 'CANCEL-1' }, message }
		cleanMessage(received, CONTACT, CONTACT_LID)
		const result = await decryptMessageAddon(received, {
			me: { id: CONTACT, lid: CONTACT_LID },
			getParent: async () => ({ messageSecret: secret })
		})
		expect(result).toMatchObject({
			ok: true,
			kind: 'eventEdit',
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
					editedMessage: { eventMessage: { name: 'Team sync', isCanceled: true } }
				}
			}
		})
	})

	it('cancels an event with the dates it was created with and a key without fromMe', async () => {
		const key = { remoteJid: ownEventKey.remoteJid, id: ownEventKey.id }
		const { message } = await send({
			content: {
				eventEdit: {
					key,
					name: 'Team sync',
					startDate,
					endDate: new Date(startDate.getTime() - 1_000),
					isCancelled: true,
					messageSecret: secret
				}
			}
		})
		expect(message.secretEncryptedMessage?.targetMessageKey?.fromMe).toBe(true)
	})

	it.each([
		[
			'an event created by someone else',
			{ key: { ...ownEventKey, fromMe: false }, name: 'X', startDate, messageSecret: secret }
		],
		['an empty event name', { key: ownEventKey, name: '   ', startDate, messageSecret: secret }],
		[
			'an endDate before startDate',
			{ key: ownEventKey, name: 'X', startDate, endDate: new Date(startDate.getTime() - 1_000), messageSecret: secret }
		],
		[
			'a negative reminder offset',
			{ key: ownEventKey, name: 'X', startDate, reminderOffsetSec: -5, messageSecret: secret }
		]
	])('rejects %s', async (_, eventEdit) => {
		await expect(send({ content: { eventEdit } })).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('ignores changes the caller makes to the edit while it is being sent', async () => {
		const eventEdit = {
			key: { ...parentKey, fromMe: true },
			name: 'Team sync',
			startDate: new Date(startDate),
			location: { degreesLatitude: 1, degreesLongitude: 2, name: 'Room B' }
		}
		let changed = false
		const { message } = await send({
			content: { eventEdit },
			onGetMessage: () => {
				changed = true
				eventEdit.key.id = 'ANOTHER-EVENT'
				eventEdit.location.name = 'Room C'
				eventEdit.startDate.setFullYear(2030)
			}
		})

		expect(changed).toBe(true)
		expect(message.secretEncryptedMessage?.targetMessageKey?.id).toBe(parentKey.id)
		const received: WAMessage = { key: { remoteJid: ME_LID, fromMe: false, id: 'EDIT-2' }, message }
		cleanMessage(received, CONTACT, CONTACT_LID)
		const result = await decryptMessageAddon(received, {
			me: { id: CONTACT, lid: CONTACT_LID },
			getParent: async () => ({ messageSecret: secret })
		})
		const edited =
			result.ok && result.kind === 'eventEdit' ? result.message.protocolMessage?.editedMessage?.eventMessage : undefined
		expect(edited?.location?.name).toBe('Room B')
		expect(Number(edited?.startTime)).toBe(Math.floor(startDate.getTime() / 1000))
	})

	it('refuses to schedule an event edit before creating its call link', async () => {
		await expect(
			send({
				content: { eventEdit: { key: ownEventKey, name: 'X', startDate, call: 'video', messageSecret: secret } },
				scheduledTimestamp: new Date(Date.now() + 60_000)
			})
		).rejects.toThrow('cannot be scheduled')
	})
})

describe('addon key snapshots', () => {
	it('reads the poll key fields once, so the wire key and the encryption name the same message', async () => {
		let idReads = 0
		let remoteJidReads = 0
		const key: Record<string, unknown> = { fromMe: false }
		Object.defineProperty(key, 'id', {
			enumerable: true,
			get: () => {
				idReads++
				if (idReads > 1) {
					throw new Error('second read secret-token')
				}

				return parentKey.id
			}
		})
		Object.defineProperty(key, 'remoteJid', {
			enumerable: true,
			get: () => {
				remoteJidReads++
				if (remoteJidReads > 1) {
					throw new Error('second read secret-token')
				}

				return CONTACT
			}
		})

		const { message } = await send({
			content: { pollVote: { key, selectedOptions: ['Pizza'] } } as never
		})

		expect(message.pollUpdateMessage?.pollCreationMessageKey).toMatchObject(parentKey)
		expect(idReads).toBe(1)
		expect(remoteJidReads).toBe(1)
		const result = await decryptAsContact(message, ME_LID, { id: CONTACT, lid: CONTACT_LID })
		expect(result).toMatchObject({ ok: true, kind: 'pollVote' })
	})

	it('maps a throwing addon key getter to a Boom, not raw', async () => {
		const key = { remoteJid: CONTACT, fromMe: false }
		Object.defineProperty(key, 'id', {
			enumerable: true,
			get: () => {
				throw new Error('key boom secret-token')
			}
		})
		const error = await send({
			content: { pollVote: { key, selectedOptions: ['Pizza'] } } as never
		}).catch(e => e)

		expect(error.output?.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})
})
