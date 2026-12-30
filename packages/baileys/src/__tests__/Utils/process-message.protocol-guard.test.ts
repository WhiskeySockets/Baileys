/**
 * Regression: the blanket `if (!message.key.fromMe) return` guard added by
 * `1d7549df1f` ("add guard for protocolMessage processing") dropped every
 * inbound protocol message — including legitimate REVOKE / MESSAGE_EDIT /
 * EPHEMERAL_SETTING / GROUP_MEMBER_LABEL_CHANGE messages from other users.
 *
 * The fix narrows the guard to the protocol message types that should only
 * ever originate from our own device, mirroring whatsmeow's
 * `handleProtocolMessage` scope. See
 * https://github.com/tulir/whatsmeow/blob/8d3700152a/message.go#L842-L845
 */
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type { AuthenticationCreds, BaileysEventEmitter, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import processMessage from '../../Utils/process-message'

const silent = P({ level: 'silent' })

const credsWithMe = (): AuthenticationCreds => ({
	...initAuthCreds(),
	me: { id: 'me@s.whatsapp.net' } as any
})

const makeContext = () => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const updates: any[] = []
	;(events as any).on('messages.update', (upd: any) => updates.push(upd))

	return {
		updates,
		ctx: {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: events,
			creds: credsWithMe(),
			keyStore: {} as any,
			signalRepository: {} as any,
			logger: silent,
			options: {},
			getMessage: async () => undefined
		}
	}
}

const protocolMessage = (
	type: proto.Message.ProtocolMessage.Type,
	extra: Partial<proto.Message.IProtocolMessage> = {}
): proto.IMessage => ({
	protocolMessage: {
		type,
		key: { id: 'target-msg-id', remoteJid: 'chat@s.whatsapp.net', fromMe: false },
		...extra
	}
})

const inbound = (id: string, fromMe: boolean, message: proto.IMessage): WAMessage => ({
	key: {
		remoteJid: 'chat@s.whatsapp.net',
		fromMe,
		id,
		participant: 'sender@s.whatsapp.net'
	},
	message,
	messageTimestamp: 1675888000
})

describe('processMessage — protocolMessage guard (regression for blanket fromMe drop)', () => {
	it('processes inbound REVOKE from a non-self sender (emits messages.update)', async () => {
		const { ctx, updates } = makeContext()
		const msg = inbound('msg-1', false, protocolMessage(proto.Message.ProtocolMessage.Type.REVOKE))

		await processMessage(msg, ctx as any)

		expect(updates).toHaveLength(1)
		expect(updates[0][0].update.messageStubType).toBeDefined()
	})

	it.each(['REVOKE', 'MESSAGE_EDIT'] as const)(
		'does not say that the changed message came from the device of the %s',
		async type => {
			const { ctx, updates } = makeContext()
			const msg = inbound(
				'msg-device',
				true,
				protocolMessage(proto.Message.ProtocolMessage.Type[type], { editedMessage: { conversation: 'edited' } })
			)
			msg.key.device = 7

			await processMessage(msg, ctx as any)

			expect(updates[0][0].key).toMatchObject({ id: 'target-msg-id', fromMe: true })
			expect(updates[0][0].key).not.toHaveProperty('device')
			expect(msg.key.device).toBe(7)
		}
	)

	it('processes inbound MESSAGE_EDIT from a non-self sender (emits messages.update)', async () => {
		const { ctx, updates } = makeContext()
		const editedMessage = { conversation: 'edited' } as proto.IMessage
		const msg = inbound(
			'msg-2',
			false,
			protocolMessage(proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, { editedMessage })
		)

		await processMessage(msg, ctx as any)

		expect(updates).toHaveLength(1)
		expect(updates[0][0].update.message?.editedMessage).toBeDefined()
		expect(updates[0][0].update).not.toHaveProperty('editTimestampMs')
	})

	it('gives the time of an edit in milliseconds next to the seconds', async () => {
		const { ctx, updates } = makeContext()
		const type = proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
		const edit = protocolMessage(type, { editedMessage: { conversation: 'edited' }, timestampMs: 1_700_000_010_250 })
		await processMessage(inbound('msg-2', false, edit), ctx as any)

		expect(updates[0][0].update).toMatchObject({ messageTimestamp: 1_700_000_010, editTimestampMs: 1_700_000_010_250 })
	})

	it('drops a spoofed HISTORY_SYNC_NOTIFICATION from a non-self sender', async () => {
		const { ctx } = makeContext()
		const msg = inbound(
			'msg-3',
			false,
			protocolMessage(proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION, {
				historySyncNotification: {} as any
			})
		)

		// Should NOT throw / NOT process the history sync. processedHistoryMessages stays empty.
		const credsBefore = ctx.creds.processedHistoryMessages?.length ?? 0
		await processMessage(msg, ctx as any)
		expect(ctx.creds.processedHistoryMessages?.length ?? 0).toBe(credsBefore)
	})

	it('drops a spoofed APP_STATE_SYNC_KEY_SHARE from a non-self sender', async () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const credUpdates: any[] = []
		;(events as any).on('creds.update', (u: any) => credUpdates.push(u))

		const ctx = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: events,
			creds: credsWithMe(),
			keyStore: { set: async () => {}, get: async () => ({}), transaction: async (w: any) => w() } as any,
			signalRepository: {} as any,
			logger: silent,
			options: {},
			getMessage: async () => undefined
		}

		const msg = inbound(
			'msg-4',
			false,
			protocolMessage(proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE, {
				appStateSyncKeyShare: { keys: [] } as any
			})
		)

		await processMessage(msg, ctx as any)

		// No creds.update fired — the spoofed key share was rejected.
		expect(credUpdates.filter(u => u.myAppStateKeyId !== undefined)).toHaveLength(0)
	})

	it('keeps the newest app state key active and ignores keys the phone does not have', async () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const credUpdates: { myAppStateKeyId?: string }[] = []
		events.on('creds.update', update => credUpdates.push(update))
		const keyId = (device: number, epoch: number) => {
			const id = Buffer.alloc(6)
			id.writeUInt16BE(device, 0)
			id.writeUInt32BE(epoch, 2)
			return id
		}

		const active = keyId(0, 5).toString('base64')
		const stored: string[] = []
		const share = async (keys: proto.Message.IAppStateSyncKey[]) => {
			const ctx = {
				shouldProcessHistoryMsg: false,
				placeholderResendCache: undefined,
				ev: events,
				creds: { ...credsWithMe(), myAppStateKeyId: active },
				keyStore: {
					set: async (data: { 'app-state-sync-key': object }) => {
						stored.push(...Object.keys(data['app-state-sync-key']))
					},
					get: async () => ({}),
					transaction: async (w: any) => w()
				} as any,
				signalRepository: {} as any,
				logger: silent,
				options: {},
				getMessage: async () => undefined
			}
			const content = protocolMessage(proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE, {
				appStateSyncKeyShare: { keys }
			})
			await processMessage(inbound(`share-${stored.length}`, true, content), ctx as any)
		}

		const keyData = { keyData: Buffer.alloc(32, 1) }
		const old = keyId(0, 3)
		const newer = keyId(1, 6)
		const newerLowerDevice = keyId(0, 6)
		await share([{ keyId: { keyId: old }, keyData }, { keyId: { keyId: keyId(0, 9) } }])
		await share([
			{ keyId: { keyId: newer }, keyData },
			{ keyId: { keyId: newerLowerDevice }, keyData }
		])
		await share([{ keyId: { keyId: keyId(0, 10) } }])

		expect(stored).toEqual([old, newer, newerLowerDevice].map(id => id.toString('base64')))
		expect(credUpdates.map(update => update.myAppStateKeyId)).toEqual([active, newerLowerDevice.toString('base64')])
	})

	it('logs only the metadata of a history notification', async () => {
		const { ctx } = makeContext()
		const lines: string[] = []
		const logger = P({ level: 'trace' }, { write: (line: string) => void lines.push(line) })
		const msg = inbound(
			'msg-5',
			true,
			protocolMessage(proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION, {
				historySyncNotification: {
					syncType: proto.Message.HistorySyncType.RECENT,
					chunkOrder: 7,
					directPath: '/v/history-chunk',
					mediaKey: Buffer.alloc(32, 1),
					initialHistBootstrapInlinePayload: Buffer.from('inline-chunk')
				}
			})
		)

		await processMessage(msg, { ...ctx, logger } as any)

		const entry = lines.map(line => JSON.parse(line)).find(line => line.msg === 'got history notification')
		expect(entry).toMatchObject({ syncType: proto.Message.HistorySyncType.RECENT, chunkOrder: 7 })
		expect(lines.join('')).not.toMatch(/mediaKey|InlinePayload|history-chunk/)
	})
})
