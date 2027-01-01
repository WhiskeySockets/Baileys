import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	BaileysEventMap,
	ChatUpdate,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import processMessage, { cleanMessage, getChatId } from '../../Utils/process-message'

const createBaseMessage = (key: Partial<WAMessage['key']>, message?: Partial<WAMessage['message']>): WAMessage => {
	return {
		key: {
			remoteJid: 'chat@s.whatsapp.net',
			fromMe: false,
			id: 'ABC',
			...key
		},
		message: message || { conversation: 'hello' },
		messageTimestamp: 1675888000
	}
}

describe('cleanMessage', () => {
	const meId = 'me@s.whatsapp.net'
	const meLid = 'me@lid'
	const otherUserId = 'other@s.whatsapp.net'

	describe('JID Normalization', () => {
		it('should correctly normalize a standard phone number JID with a device', () => {
			const message = createBaseMessage({
				remoteJid: '1234567890:15@s.whatsapp.net',
				participant: '9876543210:5@s.whatsapp.net'
			})

			cleanMessage(message, meId, meLid)

			expect(message.key.remoteJid).toBe('1234567890@s.whatsapp.net')
			expect(message.key.participant).toBe('9876543210@s.whatsapp.net')
		})

		it('should not modify a group JID', () => {
			const message = createBaseMessage({
				remoteJid: '123456-7890@g.us'
			})

			cleanMessage(message, meId, meLid)

			expect(message.key.remoteJid).toBe('123456-7890@g.us')
		})

		it('should correctly normalize a LID with a device', () => {
			const message = createBaseMessage({
				participant: '1234567890:12@lid'
			})

			cleanMessage(message, meId, meLid)

			expect(message.key.participant).toBe('1234567890@lid')
		})
	})

	describe('Hosted JID Handling', () => {
		it('should correctly normalize a hosted PN JID back to PN form', () => {
			const hostedJid = '1234567890:99@hosted'
			const message = createBaseMessage({
				remoteJid: hostedJid
			})

			cleanMessage(message, meId, meLid)

			expect(message.key.remoteJid).toBe('1234567890@s.whatsapp.net')
		})

		it('should correctly normalize a hosted LID JID back to LID form', () => {
			const hostedLidJid = '9876543210:99@hosted.lid'
			const message = createBaseMessage({
				participant: hostedLidJid
			})

			cleanMessage(message, meId, meLid)

			expect(message.key.participant).toBe('9876543210@lid')
		})
	})

	describe('Reaction Message Perspective', () => {
		it("should correct the perspective of a reaction to another user's message", () => {
			const message = createBaseMessage(
				{ fromMe: false, participant: otherUserId },
				{
					reactionMessage: {
						key: {
							remoteJid: 'chat@s.whatsapp.net',
							fromMe: false,
							id: 'MSG_THEY_SENT',
							participant: otherUserId
						},
						text: '😂'
					}
				}
			)

			cleanMessage(message, meId, meLid)

			const reactionKey = message.message!.reactionMessage!.key!
			expect(reactionKey.fromMe).toBe(false)
		})

		it('should not modify a reaction on a message I sent from another device', () => {
			const message = createBaseMessage(
				{ fromMe: true },
				{
					reactionMessage: {
						key: { remoteJid: 'chat@s.whatsapp.net', fromMe: true, id: 'MSG_I_SENT' },
						text: '❤️'
					}
				}
			)

			const originalReactionKey = { ...message.message!.reactionMessage!.key! }

			cleanMessage(message, meId, meLid)

			const reactionKey = message.message!.reactionMessage!.key!
			expect(reactionKey).toEqual(originalReactionKey)
		})
	})

	describe('Edge Cases', () => {
		it('should not crash if JIDs are undefined', () => {
			const message = createBaseMessage({
				remoteJid: undefined,
				participant: undefined
			})

			expect(() => cleanMessage(message, meId, meLid)).not.toThrow()
		})

		it('should not crash on an empty message object', () => {
			const message = createBaseMessage({}, {})
			expect(() => cleanMessage(message, meId, meLid)).not.toThrow()
		})
	})
})

describe('getChatId', () => {
	it('returns remoteJid for a regular 1:1 chat', () => {
		expect(getChatId({ remoteJid: 'peer@s.whatsapp.net', fromMe: false, id: 'X' })).toBe('peer@s.whatsapp.net')
	})

	it('returns remoteJid for a group chat (broadcast check is false)', () => {
		expect(getChatId({ remoteJid: '120363@g.us', fromMe: false, id: 'X' })).toBe('120363@g.us')
	})

	it('returns remoteJid for status broadcast (status is special-cased to remoteJid)', () => {
		expect(
			getChatId({
				remoteJid: 'status@broadcast',
				participant: 'someone@s.whatsapp.net',
				fromMe: false,
				id: 'X'
			})
		).toBe('status@broadcast')
	})

	it('returns participant for non-status broadcast received from peer', () => {
		expect(
			getChatId({
				remoteJid: '12345@broadcast',
				participant: 'sender@s.whatsapp.net',
				fromMe: false,
				id: 'X'
			})
		).toBe('sender@s.whatsapp.net')
	})

	it('returns remoteJid for non-status broadcast sent by me', () => {
		expect(
			getChatId({
				remoteJid: '12345@broadcast',
				participant: 'me@s.whatsapp.net',
				fromMe: true,
				id: 'X'
			})
		).toBe('12345@broadcast')
	})

	it('throws when remoteJid is missing', () => {
		expect(() => getChatId({ fromMe: false, id: 'X' })).toThrow(/missing remoteJid/)
	})

	it('throws when broadcast key has no participant', () => {
		expect(() => getChatId({ remoteJid: '12345@broadcast', fromMe: false, id: 'X' })).toThrow(/missing participant/)
	})
})

describe('processMessage — chat disappearing duration updates', () => {
	const makeContext = () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const chatUpdates: ChatUpdate[] = []
		events.on('chats.update', updates => chatUpdates.push(...updates))
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '15550000000@s.whatsapp.net', lid: '100000000000000@lid' }
		}

		return {
			chatUpdates,
			ctx: {
				shouldProcessHistoryMsg: false,
				placeholderResendCache: undefined,
				ev: events,
				creds,
				keyStore: {} as SignalKeyStoreWithTransaction,
				signalRepository: {} as SignalRepositoryWithLIDStore,
				logger: P({ level: 'silent' }),
				options: {},
				getMessage: async () => undefined
			}
		}
	}

	it('emits ephemeralExpiration from incoming 1:1 message contextInfo', async () => {
		const { ctx, chatUpdates } = makeContext()
		const decoded = proto.Message.decode(
			proto.Message.encode({
				extendedTextMessage: {
					text: 'hello',
					contextInfo: {
						expiration: 7776000,
						ephemeralSettingTimestamp: 1700000000,
						disappearingMode: {
							initiator: proto.DisappearingMode.Initiator.CHANGED_IN_CHAT
						}
					}
				}
			}).finish()
		)

		await processMessage(
			createBaseMessage({ remoteJid: '15551112222@s.whatsapp.net', fromMe: false, id: 'EPH-1' }, decoded),
			ctx
		)

		expect(chatUpdates).toHaveLength(1)
		expect(chatUpdates[0]!.ephemeralExpiration).toBe(7776000)
		expect(chatUpdates[0]!.ephemeralSettingTimestamp).toBe(1700000000)
		expect(chatUpdates[0]!.disappearingMode?.initiator).toBe(proto.DisappearingMode.Initiator.CHANGED_IN_CHAT)
	})

	it('emits ephemeralExpiration: null when incoming 1:1 message explicitly clears ephemerality with a timestamp', async () => {
		const { ctx, chatUpdates } = makeContext()
		const decoded = proto.Message.decode(
			proto.Message.encode({
				extendedTextMessage: {
					text: 'off',
					contextInfo: {
						expiration: 0,
						ephemeralSettingTimestamp: 1700000500
					}
				}
			}).finish()
		)

		await processMessage(
			createBaseMessage({ remoteJid: '15551112222@s.whatsapp.net', fromMe: false, id: 'EPH-OFF' }, decoded),
			ctx
		)

		expect(chatUpdates).toHaveLength(1)
		expect(chatUpdates[0]!.ephemeralExpiration).toBeNull()
		expect(chatUpdates[0]!.ephemeralSettingTimestamp).toBe(1700000500)
	})

	it('does not emit ephemeralExpiration for a decoded reply without ephemeral fields on the wire', async () => {
		const { ctx, chatUpdates } = makeContext()
		const decoded = proto.Message.decode(
			proto.Message.encode({
				extendedTextMessage: {
					text: 'reply',
					contextInfo: {
						stanzaId: 'PREV-1'
					}
				}
			}).finish()
		)

		await processMessage(
			createBaseMessage({ remoteJid: '15551112222@s.whatsapp.net', fromMe: false, id: 'REPLY-1' }, decoded),
			ctx
		)

		expect(chatUpdates).toHaveLength(1)
		expect(chatUpdates[0]!.ephemeralExpiration).toBeUndefined()
		expect(chatUpdates[0]!.ephemeralSettingTimestamp).toBeUndefined()
	})

	it('does not copy contextInfo.expiration onto chats.update for group chats', async () => {
		const { ctx, chatUpdates } = makeContext()
		const decoded = proto.Message.decode(
			proto.Message.encode({
				extendedTextMessage: {
					text: 'group hello',
					contextInfo: {
						expiration: 86400,
						ephemeralSettingTimestamp: 1700000000
					}
				}
			}).finish()
		)

		await processMessage(
			createBaseMessage(
				{ remoteJid: '120363000000001@g.us', participant: '15551112222@s.whatsapp.net', fromMe: false, id: 'GRP-1' },
				decoded
			),
			ctx
		)

		expect(chatUpdates).toHaveLength(1)
		expect(chatUpdates[0]!.ephemeralExpiration).toBeUndefined()
	})

	it('preserves the mode of an explicit timer change', async () => {
		const { ctx, chatUpdates } = makeContext()
		const disappearingMode = { initiator: proto.DisappearingMode.Initiator.CHANGED_IN_CHAT, initiatedByMe: false }
		const msg = createBaseMessage(
			{ remoteJid: '11@lid', id: 'change', fromMe: false },
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration: 0,
					disappearingMode
				}
			}
		)
		await processMessage(msg, ctx)
		expect(chatUpdates[0]).toMatchObject({ ephemeralExpiration: null, disappearingMode })
	})

	it('updates chat disappearing duration on EPHEMERAL_SYNC_RESPONSE in 1:1 chats', async () => {
		const { ctx, chatUpdates } = makeContext()
		const msg = createBaseMessage(
			{ remoteJid: '15551112222@s.whatsapp.net', fromMe: false, id: 'ESR-1' },
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
					ephemeralExpiration: 7776000,
					ephemeralSettingTimestamp: 1700001000,
					disappearingMode: {
						initiator: proto.DisappearingMode.Initiator.CHANGED_IN_CHAT
					}
				}
			}
		)

		await processMessage(msg, ctx)

		expect(chatUpdates).toHaveLength(1)
		expect(chatUpdates[0]).toMatchObject({
			id: '15551112222@s.whatsapp.net',
			ephemeralExpiration: 7776000,
			ephemeralSettingTimestamp: 1700001000
		})
		expect(chatUpdates[0]!.disappearingMode?.initiator).toBe(proto.DisappearingMode.Initiator.CHANGED_IN_CHAT)
	})

	it('ignores EPHEMERAL_SYNC_RESPONSE for group chats', async () => {
		const { ctx, chatUpdates } = makeContext()
		const msg = createBaseMessage(
			{ remoteJid: '120363000000001@g.us', participant: '15551112222@s.whatsapp.net', fromMe: false, id: 'ESR-GRP' },
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
					ephemeralExpiration: 7776000,
					ephemeralSettingTimestamp: 1700001000
				}
			}
		)

		await processMessage(msg, ctx)

		expect(chatUpdates).toHaveLength(0)
	})
})

describe('processMessage — placeholder resend PDO response', () => {
	it('cleans uncached WebMessageInfo keys when the phone replies after cache expiry', async () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const upserts: BaileysEventMap['messages.upsert'][] = []
		events.on('messages.upsert', data => upserts.push(data))
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '15550000000:5@s.whatsapp.net', lid: '100000000000000:5@lid' }
		}

		const webMessageInfoBytes = proto.WebMessageInfo.encode({
			key: {
				remoteJid: '1073892823124:0@lid',
				fromMe: false,
				id: 'AD-UNCACHED'
			},
			message: { conversation: 'Hello from ad' },
			messageTimestamp: 1773209919
		}).finish()

		await processMessage(
			{
				key: { remoteJid: '15550000000@s.whatsapp.net', fromMe: true, id: 'PDO-RESP-1' },
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
						peerDataOperationRequestResponseMessage: {
							stanzaId: 'PDO-REQ-99',
							peerDataOperationResult: [
								{
									placeholderMessageResendResponse: {
										webMessageInfoBytes
									}
								}
							]
						}
					}
				},
				messageTimestamp: 1773209920
			},
			{
				shouldProcessHistoryMsg: false,
				placeholderResendCache: undefined,
				ev: events,
				creds,
				keyStore: {} as SignalKeyStoreWithTransaction,
				signalRepository: {} as SignalRepositoryWithLIDStore,
				logger: P({ level: 'silent' }),
				options: {},
				getMessage: async () => undefined
			}
		)

		expect(upserts).toHaveLength(1)
		expect(upserts[0]!.requestId).toBe('PDO-REQ-99')
		expect(upserts[0]!.messages[0]!.key.remoteJid).toBe('1073892823124@lid')
		expect(upserts[0]!.messages[0]!.message?.conversation).toBe('Hello from ad')
	})
})

describe('processMessage — namespace-aware JID comparison on revokes', () => {
	it('does not mark an admin-revoked group message fromMe when a peer LID shares digits with me.id', async () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const forgotten: WAMessageKey[] = []
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '15550000000:5@s.whatsapp.net', lid: '99999999999999:5@lid' }
		}

		await processMessage(
			{
				key: {
					remoteJid: '120363000000001@g.us',
					participant: '15551112222@s.whatsapp.net',
					fromMe: false,
					id: 'ADMIN-REVOKE-1'
				},
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.REVOKE,
						key: {
							remoteJid: '120363000000001@g.us',
							participant: '15550000000@lid',
							fromMe: false,
							id: 'TARGET-MSG-1'
						}
					}
				},
				messageTimestamp: 1773209920
			},
			{
				shouldProcessHistoryMsg: false,
				ev: events,
				creds,
				keyStore: {} as SignalKeyStoreWithTransaction,
				signalRepository: {} as SignalRepositoryWithLIDStore,
				logger: P({ level: 'silent' }),
				options: {},
				getMessage: async () => undefined,
				messageSecretStore: {
					rememberMessages: () => {},
					forget: async (keys: WAMessageKey[]) => {
						forgotten.push(...keys)
					}
				} as any
			}
		)

		expect(forgotten).toEqual([
			{
				remoteJid: '120363000000001@g.us',
				id: 'TARGET-MSG-1',
				fromMe: false,
				participant: '15550000000@lid'
			}
		])
	})

	it('keeps original sender on admin revoke when admin PN and sender LID share digits', async () => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		const forgotten: WAMessageKey[] = []
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '15559999999:5@s.whatsapp.net', lid: '15551112222:5@lid' }
		}

		await processMessage(
			{
				key: {
					remoteJid: '120363000000001@g.us',
					participant: '15551112222@s.whatsapp.net',
					fromMe: false,
					id: 'ADMIN-REVOKE-2'
				},
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.REVOKE,
						key: {
							remoteJid: '120363000000001@g.us',
							participant: '15551112222@lid',
							fromMe: false,
							id: 'TARGET-MSG-2'
						}
					}
				},
				messageTimestamp: 1773209921
			},
			{
				shouldProcessHistoryMsg: false,
				ev: events,
				creds,
				keyStore: {} as SignalKeyStoreWithTransaction,
				signalRepository: {} as SignalRepositoryWithLIDStore,
				logger: P({ level: 'silent' }),
				options: {},
				getMessage: async () => undefined,
				messageSecretStore: {
					rememberMessages: () => {},
					forget: async (keys: WAMessageKey[]) => {
						forgotten.push(...keys)
					}
				} as any
			}
		)

		expect(forgotten).toEqual([
			{
				remoteJid: '120363000000001@g.us',
				id: 'TARGET-MSG-2',
				fromMe: true,
				participant: '15551112222@lid'
			}
		])
	})
})
