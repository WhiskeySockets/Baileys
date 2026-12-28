import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { SignalError } from 'libsignal'
import P from 'pino'
import { proto } from 'protococktail'
import type { SignalRepositoryWithLIDStore } from '../../Types'
import {
	decodeMessageNode,
	decryptMessageNode,
	MISSING_KEYS_ERROR_TEXT,
	unwrapDeviceSentMessage
} from '../../Utils/decode-wa-message'
import { writeRandomPadMax16 } from '../../Utils/generics'
import { RetryReason } from '../../Utils/message-retry-manager'
import type { BinaryNode } from '../../WABinary'

const ME_ID = '5511999999999@s.whatsapp.net'
const ME_LID = '111111111111111@lid'
const PEER_ID = '5511888888888@s.whatsapp.net'
const GROUP_ID = '120363000000000000@g.us'

const message = (attrs: Record<string, string>): BinaryNode => ({
	tag: 'message',
	attrs: { t: '1700000000', ...attrs },
	content: []
})

const captureThrow = (fn: () => unknown): unknown => {
	try {
		fn()
	} catch (err) {
		return err
	}

	throw new Error('expected function to throw')
}

describe('decodeMessageNode', () => {
	describe('validation', () => {
		it('throws Boom when stanza has no id attribute', () => {
			const stanza = message({ from: PEER_ID })
			const err = captureThrow(() => decodeMessageNode(stanza, ME_ID, ME_LID))
			expect(err).toBeInstanceOf(Boom)
			expect((err as Error).message).toMatch(/missing id/)
		})

		it('throws Boom when stanza has no from attribute', () => {
			const stanza = message({ id: 'MSG_1' })
			const err = captureThrow(() => decodeMessageNode(stanza, ME_ID, ME_LID))
			expect(err).toBeInstanceOf(Boom)
			expect((err as Error).message).toMatch(/missing from/)
		})

		it('throws Boom for an unknown jid type', () => {
			const stanza = message({ id: 'MSG_1', from: 'unknown@server' })
			expect(() => decodeMessageNode(stanza, ME_ID, ME_LID)).toThrow(/Unknown message type/)
		})

		it('throws Boom for group message without participant', () => {
			const stanza = message({ id: 'MSG_1', from: GROUP_ID })
			expect(() => decodeMessageNode(stanza, ME_ID, ME_LID)).toThrow(/No participant/)
		})
	})

	describe('happy paths', () => {
		it('decodes a 1:1 incoming chat message', () => {
			const stanza = message({ id: 'MSG_1', from: PEER_ID })
			const result = decodeMessageNode(stanza, ME_ID, ME_LID)

			expect(result.fullMessage.key.id).toBe('MSG_1')
			expect(result.fullMessage.key.remoteJid).toBe(PEER_ID)
			expect(result.fullMessage.key.fromMe).toBeFalsy()
			expect(result.author).toBe(PEER_ID)
		})

		it('decodes an outgoing chat message (recipient set, from = me)', () => {
			const stanza = message({ id: 'MSG_2', from: ME_ID, recipient: PEER_ID })
			const result = decodeMessageNode(stanza, ME_ID, ME_LID)

			expect(result.fullMessage.key.fromMe).toBe(true)
			expect(result.fullMessage.key.remoteJid).toBe(PEER_ID)
		})

		it('rejects a recipient-tagged message that is not from me', () => {
			const stanza = message({ id: 'MSG_3', from: PEER_ID, recipient: ME_ID })
			expect(() => decodeMessageNode(stanza, ME_ID, ME_LID)).toThrow(/not from me/)
		})

		it('decodes a Meta AI reply from its @bot JID as a 1:1 chat', () => {
			const stanza = message({ id: 'BOT_1', from: '867051314767696@bot' })
			const result = decodeMessageNode(stanza, ME_ID, ME_LID)

			expect(result.fullMessage.key.remoteJid).toBe('867051314767696@bot')
			expect(result.fullMessage.key.fromMe).toBeFalsy()
			expect(result.author).toBe('867051314767696@bot')
		})

		it('decodes a group message', () => {
			const stanza = message({ id: 'MSG_G', from: GROUP_ID, participant: PEER_ID })
			const result = decodeMessageNode(stanza, ME_ID, ME_LID)

			expect(result.fullMessage.key.remoteJid).toBe(GROUP_ID)
			expect(result.fullMessage.key.participant).toBe(PEER_ID)
			expect(result.author).toBe(PEER_ID)
		})

		it('decodes a <status> stanza as a status@broadcast message from its participant', () => {
			const stanza: BinaryNode = {
				tag: 'status',
				attrs: { t: '1700000000', id: 'ST_1', from: 'status@broadcast', participant: PEER_ID, type: 'media' },
				content: []
			}
			const result = decodeMessageNode(stanza, ME_ID, ME_LID)

			expect(result.fullMessage.key.remoteJid).toBe('status@broadcast')
			expect(result.fullMessage.key.participant).toBe(PEER_ID)
			expect(result.fullMessage.key.fromMe).toBeFalsy()
			expect(result.author).toBe(PEER_ID)
		})
	})
})

describe('deviceSentMessage unwrap', () => {
	const secret = Buffer.alloc(32, 0x5a)

	it('keeps the outer messageSecret of a message sent from our phone', async () => {
		// the phone moves messageContextInfo onto the wrapper (WAWebDeviceSentMessageProtoUtils.wrapDeviceSentMessage)
		const sent = proto.Message.encode({
			deviceSentMessage: {
				destinationJid: PEER_ID,
				message: { pollCreationMessageV3: { name: 'lunch?', options: [{ optionName: 'yes' }] } }
			},
			messageContextInfo: { messageSecret: secret }
		}).finish()
		const repository = {
			lidMapping: { getLIDForPN: async () => null },
			decryptMessage: async () => writeRandomPadMax16(sent)
		} as unknown as SignalRepositoryWithLIDStore
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { t: '1700000000', id: 'PHONE_1', from: ME_ID.replace('@', ':0@'), recipient: PEER_ID, type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('ciphertext') }]
		}

		const { fullMessage, decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await decrypt()

		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.message?.pollCreationMessageV3?.name).toBe('lunch?')
		expect(fullMessage.message?.deviceSentMessage).toBeFalsy()
		expect(Buffer.from(fullMessage.message!.messageContextInfo!.messageSecret!)).toEqual(secret)
	})

	it.each([false, true])('keeps the HD association from an own echo with inner context %s', async hasInnerContext => {
		const messageAssociation = {
			associationType: proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD,
			parentMessageKey: { id: 'standard-photo', fromMe: true, remoteJid: PEER_ID }
		}
		const sent = proto.Message.encode({
			deviceSentMessage: {
				destinationJid: PEER_ID,
				message: {
					imageMessage: { directPath: '/hd-photo' },
					messageContextInfo: hasInnerContext ? { supportPayload: 'inner', capiCreatedGroup: false } : undefined
				}
			},
			messageContextInfo: {
				messageAssociation,
				supportPayload: 'outer',
				capiCreatedGroup: true,
				reportingTokenVersion: 1
			}
		}).finish()
		const repository = {
			lidMapping: { getLIDForPN: async () => null },
			decryptMessage: async () => writeRandomPadMax16(sent)
		} as unknown as SignalRepositoryWithLIDStore
		const stanza = message({ id: 'hd-photo', from: ME_ID.replace('@', ':0@'), recipient: PEER_ID, type: 'media' })
		stanza.content = [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('ciphertext') }]
		const { fullMessage, decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await decrypt()

		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.message?.deviceSentMessage).toBeFalsy()
		expect(fullMessage.message?.imageMessage?.directPath).toBe('/hd-photo')
		expect(fullMessage.message?.messageContextInfo).toMatchObject({
			messageAssociation,
			supportPayload: hasInnerContext ? 'inner' : 'outer',
			capiCreatedGroup: !hasInnerContext,
			reportingTokenVersion: 1
		})
	})

	it("prefers the inner message's own secret", () => {
		const inner = Buffer.alloc(32, 0x11)
		const unwrapped = unwrapDeviceSentMessage(
			proto.Message.decode(
				proto.Message.encode({
					deviceSentMessage: { message: { conversation: 'hi', messageContextInfo: { messageSecret: inner } } },
					messageContextInfo: { messageSecret: secret, messageAddOnDurationInSecs: 60 }
				}).finish()
			)
		)
		expect(Buffer.from(unwrapped.messageContextInfo!.messageSecret!)).toEqual(inner)
		expect(unwrapped.messageContextInfo!.messageAddOnDurationInSecs).toBe(60)
	})

	it('returns other messages untouched', () => {
		const msg = { conversation: 'hi', messageContextInfo: { messageSecret: secret } }
		expect(unwrapDeviceSentMessage(msg)).toBe(msg)
	})
})

describe('group direct sends (group history bundles)', () => {
	it.each([
		['without content', undefined],
		['with empty content', new Uint8Array(0)]
	])('decrypts the pairwise <enc> and ignores the empty skmsg <enc> %s', async (_, skmsgContent) => {
		const bundle = proto.Message.encode({
			messageHistoryBundle: {
				mimetype: 'application/protobuf',
				messageHistoryMetadata: { historyReceivers: [ME_LID], messageCount: 1, oldestMessageTimestampInWindow: 1 }
			}
		}).finish()
		const decryptGroupMessage = jest.fn()
		const repository = {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			decryptMessage: async () => writeRandomPadMax16(bundle),
			decryptGroupMessage
		} as unknown as SignalRepositoryWithLIDStore
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { t: '1700000000', id: 'BUNDLE', from: GROUP_ID, participant: '222222222222222@lid', type: 'media' },
			content: [
				{ tag: 'enc', attrs: { v: '2', type: 'msg', mediatype: 'group_history' }, content: Buffer.from('ct') },
				{
					tag: 'enc',
					attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' },
					...(skmsgContent ? { content: skmsgContent } : {})
				}
			]
		}

		const { fullMessage, decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await decrypt()

		expect(decryptGroupMessage).not.toHaveBeenCalled()
		expect(fullMessage.messageStubType).toBeFalsy()
		expect(fullMessage.message?.messageHistoryBundle?.messageHistoryMetadata?.historyReceivers).toEqual([ME_LID])
	})
})

describe('empty pairwise <enc>', () => {
	it('still tries to decrypt an empty msg <enc>, only the empty skmsg is skipped', async () => {
		const decryptMessage = jest.fn(async () => {
			throw new Error('bad mac')
		})
		const repository = {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			decryptMessage,
			decryptGroupMessage: jest.fn()
		} as unknown as SignalRepositoryWithLIDStore
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { t: '1700000000', id: 'EMPTY', from: GROUP_ID, participant: '222222222222222@lid', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array(0) }]
		}

		const { decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await decrypt()

		expect(decryptMessage).toHaveBeenCalledTimes(1)
	})

	it('still tries to decrypt an empty skmsg <enc> without the group history marker', async () => {
		const decryptGroupMessage = jest.fn(async () => {
			throw new Error('no sender key')
		})
		const repository = {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			decryptMessage: jest.fn(),
			decryptGroupMessage
		} as unknown as SignalRepositoryWithLIDStore
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { t: '1700000000', id: 'EMPTY_SK', from: GROUP_ID, participant: '222222222222222@lid', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array(0) }]
		}

		const { decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await decrypt()

		expect(decryptGroupMessage).toHaveBeenCalledTimes(1)
	})
})

describe('retry reason of a failed decryption', () => {
	const groupStanza = (...types: string[]): BinaryNode => ({
		tag: 'message',
		attrs: { t: '1700000000', id: 'FAILED', from: GROUP_ID, participant: '222222222222222:5@lid', type: 'text' },
		content: types.map(type => ({ tag: 'enc', attrs: { v: '2', type }, content: Buffer.from('ct') }))
	})
	const failWith = (pairwise: Error, group: Error = new SignalError('NO_SESSION', 'no sender key record')) =>
		({
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			decryptMessage: async () => {
				throw pairwise
			},
			decryptGroupMessage: async () => {
				throw group
			}
		}) as unknown as SignalRepositoryWithLIDStore
	const reasonFor = async (stanza: BinaryNode, repository: SignalRepositoryWithLIDStore) => {
		const message = decryptMessageNode(stanza, ME_ID, ME_LID, repository, P({ level: 'silent' }))
		await message.decrypt()
		return message.getRetryReason()
	}

	it.each([
		['NO_SESSION', 'decrypt: SessionNotFound', RetryReason.SignalErrorNoSession],
		['INVALID_KEY', 'bad public key', RetryReason.SignalErrorInvalidKey],
		['INVALID_MESSAGE', 'decrypt: BadMac', RetryReason.SignalErrorBadMac],
		['INVALID_MESSAGE', 'message counter exceeds future limit', RetryReason.SignalErrorFutureMessage],
		['INVALID_MESSAGE', 'invalid signature', RetryReason.SignalErrorInvalidMessage],
		['MISSING_PRE_KEY', 'unknown prekey', undefined]
	] as const)('maps %s (%s) to %s', async (code, message, reason) => {
		expect(await reasonFor(groupStanza('msg'), failWith(new SignalError(code, message)))).toBe(reason)
	})

	it('reports a missing sender key as no session', async () => {
		expect(await reasonFor(groupStanza('skmsg'), failWith(new Error('unused')))).toBe(RetryReason.SignalErrorNoSession)
	})

	it('reports the pairwise failure, not the missing sender key it causes', async () => {
		const repository = failWith(new SignalError('INVALID_MESSAGE', 'decrypt: BadMac'))
		expect(await reasonFor(groupStanza('pkmsg', 'skmsg'), repository)).toBe(RetryReason.SignalErrorBadMac)
	})

	it('reports the sender key failure when the pairwise message was already used', async () => {
		const repository = failWith(new Error(MISSING_KEYS_ERROR_TEXT))
		expect(await reasonFor(groupStanza('pkmsg', 'skmsg'), repository)).toBe(RetryReason.SignalErrorNoSession)
	})
})

describe('decodeMessageNode — username attributes', () => {
	it('sets remoteJidUsername from stanza.attrs.username on incoming 1:1 messages from a LID username sender', () => {
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'USER-1',
				from: '122299361538159@lid',
				type: 'text',
				addressing_mode: 'lid',
				username: 'alice_user',
				notify: 'Alice'
			}
		}

		const { fullMessage } = decodeMessageNode(stanza, ME_ID, ME_LID)

		expect(fullMessage.key.fromMe).toBe(false)
		expect(fullMessage.key.remoteJid).toBe('122299361538159@lid')
		expect(fullMessage.key.remoteJidAlt).toBeUndefined()
		expect(fullMessage.key.remoteJidUsername).toBe('alice_user')
		expect(fullMessage.key.addressingMode).toBe('lid')
	})

	it('uses peer_recipient_username/recipient_username on fromMe 1:1 messages and does not fall back to own username', () => {
		const withPeerRecipient: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'USER-2',
				from: ME_LID,
				recipient: '122299361538159@lid',
				type: 'text',
				username: 'my_own_username',
				peer_recipient_username: 'alice_user'
			}
		}
		expect(decodeMessageNode(withPeerRecipient, ME_ID, ME_LID).fullMessage.key.remoteJidUsername).toBe('alice_user')

		const onlyOwnUsername: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'USER-3',
				from: ME_LID,
				recipient: '122299361538159@lid',
				type: 'text',
				username: 'my_own_username'
			}
		}
		expect(decodeMessageNode(onlyOwnUsername, ME_ID, ME_LID).fullMessage.key.remoteJidUsername).toBeUndefined()
	})

	it('reads participantUsername from stanza.attrs.username on incoming status broadcasts', () => {
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'USER-STATUS',
				from: 'status@broadcast',
				participant: '122299361538159@lid',
				type: 'text',
				username: 'alice_user'
			}
		}

		const { fullMessage } = decodeMessageNode(stanza, ME_ID, ME_LID)

		expect(fullMessage.key.remoteJidUsername).toBeUndefined()
		expect(fullMessage.key.participantUsername).toBe('alice_user')
	})

	it('keeps participantUsername on group messages and leaves remoteJidUsername undefined', () => {
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'USER-GRP',
				from: GROUP_ID,
				participant: '122299361538159@lid',
				participant_username: 'alice_user',
				type: 'text',
				addressing_mode: 'lid'
			}
		}

		const { fullMessage } = decodeMessageNode(stanza, ME_ID, ME_LID)

		expect(fullMessage.key.remoteJidUsername).toBeUndefined()
		expect(fullMessage.key.participantUsername).toBe('alice_user')
	})

	it('uses recipient_pn/peer_recipient_pn for remoteJidAlt on fromMe 1:1 messages and never falls back to sender_pn', () => {
		const ALICE_LID = '200000000000001@lid'
		const ALICE_PN = '5511777777777@s.whatsapp.net'

		const withRecipientPn: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'ALT-1',
				from: ME_LID,
				recipient: ALICE_LID,
				sender_pn: ME_ID,
				recipient_pn: ALICE_PN,
				type: 'text'
			}
		}
		expect(decodeMessageNode(withRecipientPn, ME_ID, ME_LID).fullMessage.key).toMatchObject({
			fromMe: true,
			remoteJid: ALICE_LID,
			remoteJidAlt: ALICE_PN
		})

		const withOnlySenderPn: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'ALT-2',
				from: ME_LID,
				recipient: ALICE_LID,
				sender_pn: ME_ID,
				type: 'text'
			}
		}
		expect(decodeMessageNode(withOnlySenderPn, ME_ID, ME_LID).fullMessage.key.remoteJidAlt).toBeUndefined()

		const mixedFromPnToLid: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'ALT-3',
				from: ME_ID,
				recipient: ALICE_LID,
				peer_recipient_pn: ALICE_PN,
				type: 'text'
			}
		}
		expect(decodeMessageNode(mixedFromPnToLid, ME_ID, ME_LID).fullMessage.key).toMatchObject({
			fromMe: true,
			remoteJid: ALICE_LID,
			remoteJidAlt: ALICE_PN
		})

		// a message to Meta AI belongs to the bot's chat, and our own address must not become its alternate
		const toMetaAi: BinaryNode = {
			tag: 'message',
			attrs: {
				t: '1700000000',
				id: 'ALT-4',
				from: ME_ID,
				recipient: '867051314767696@bot',
				sender_lid: ME_LID,
				recipient_lid: ALICE_LID,
				type: 'text'
			}
		}
		expect(decodeMessageNode(toMetaAi, ME_ID, ME_LID).fullMessage.key).toMatchObject({
			fromMe: true,
			remoteJid: '867051314767696@bot',
			remoteJidAlt: undefined
		})
	})
})

describe('native bot routing', () => {
	const BOT = '867051314767696@bot'

	it('files a bot message under the bot chat', () => {
		const result = decodeMessageNode(message({ id: 'MSG_B', from: BOT }), ME_ID, ME_LID)

		expect(result.fullMessage.key.remoteJid).toBe(BOT)
		expect(result.fullMessage.key.fromMe).toBe(false)
		expect(result.author).toBe(BOT)
	})

	it("files our other device's copy of a message to the bot under the bot chat", () => {
		const result = decodeMessageNode(
			message({ id: 'MSG_C', from: '111111111111111:2@lid', recipient: BOT }),
			ME_ID,
			ME_LID
		)

		expect(result.fullMessage.key.remoteJid).toBe(BOT)
		expect(result.fullMessage.key.fromMe).toBe(true)
	})

	it('gives the bot chat no alternate JID or username, even when the copy carries our own', () => {
		const result = decodeMessageNode(
			message({
				id: 'MSG_A',
				from: '111111111111111:2@lid',
				recipient: BOT,
				sender_pn: '5511999999999:2@s.whatsapp.net',
				peer_recipient_username: 'my_username'
			}),
			ME_ID,
			ME_LID
		)

		expect(result.fullMessage.key.remoteJid).toBe(BOT)
		expect(result.fullMessage.key.remoteJidAlt).toBeUndefined()
		expect(result.fullMessage.key.remoteJidUsername).toBeUndefined()
	})

	it('keeps a message from someone else that names the bot as recipient in their chat', () => {
		const result = decodeMessageNode(message({ id: 'MSG_T', from: PEER_ID, recipient: BOT }), ME_ID, ME_LID)

		expect(result.fullMessage.key.remoteJid).toBe(PEER_ID)
		expect(result.fullMessage.key.fromMe).toBe(false)
	})

	it('routes an inline @bot reply with <meta target_chat_jid> into that 1:1 chat with the bot as participant', () => {
		const PEER_LID = '222222222222222@lid'
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { id: 'BOT_INLINE_1', from: BOT, t: '1700000000', type: 'text' },
			content: [
				{ tag: 'meta', attrs: { target_id: 'PROMPT_1', target_chat_jid: PEER_LID, target_sender_jid: ME_LID } },
				{ tag: 'bot', attrs: { edit: 'first' } }
			]
		}
		const result = decodeMessageNode(stanza, ME_ID, ME_LID)

		expect(result.fullMessage.key.remoteJid).toBe(PEER_LID)
		expect(result.fullMessage.key.participant).toBe(BOT)
		expect(result.fullMessage.key.fromMe).toBe(false)
		expect(result.fullMessage.key.remoteJidAlt).toBeUndefined()
		expect(result.fullMessage.key.remoteJidUsername).toBeUndefined()
		expect(result.author).toBe(BOT)
	})

	it('routes an inline legacy PN bot reply via <meta target_chat_jid_lid> into that 1:1 chat', () => {
		const PN_BOT = '13135550002@s.whatsapp.net'
		const PEER_LID = '222222222222222@lid'
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { id: 'BOT_PN_INLINE_1', from: PN_BOT, t: '1700000000', type: 'text' },
			content: [
				{
					tag: 'meta',
					attrs: { target_id: 'PROMPT_1', target_chat_jid: PEER_ID, target_chat_jid_lid: PEER_LID }
				},
				{ tag: 'bot', attrs: { edit: 'full' } }
			]
		}
		const result = decodeMessageNode(stanza, ME_ID, ME_LID)

		expect(result.fullMessage.key.remoteJid).toBe(PEER_LID)
		expect(result.fullMessage.key.participant).toBe(PN_BOT)
		expect(result.fullMessage.key.remoteJidAlt).toBeUndefined()
		expect(result.author).toBe(PN_BOT)
	})
})

describe('decodeMessageNode fromThis (#3540, #2000)', () => {
	const MY_ID = '5511999999999:34@s.whatsapp.net'
	const MY_LID = '111111111111111:34@lid'

	it('is true when this device sent it (group participant :34)', () => {
		const stanza = message({ id: 'FT_1', from: GROUP_ID, participant: MY_ID })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.key.fromThis).toBe(true)
	})

	it('is false when the phone sent it (participant :0)', () => {
		const stanza = message({ id: 'FT_2', from: GROUP_ID, participant: '5511999999999:0@s.whatsapp.net' })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.key.fromThis).toBe(false)
	})

	it('is false when another linked device sent it (:35), LID form included', () => {
		const stanza = message({ id: 'FT_3', from: GROUP_ID, participant: '111111111111111:35@lid' })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.key.fromThis).toBe(false)
	})

	it('is true for a 1:1 copy from this device (from :34, recipient set)', () => {
		const stanza = message({ id: 'FT_4', from: MY_ID, recipient: PEER_ID })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromThis).toBe(true)
	})

	it('is null when the stanza carries no sending device', () => {
		const stanza = message({ id: 'FT_5', from: GROUP_ID, participant: ME_ID })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromMe).toBe(true)
		expect(fullMessage.key.fromThis).toBeNull()
	})

	it('is false when a PN author only collides with our LID digits', () => {
		const stanza = message({ id: 'FT_7', from: GROUP_ID, participant: '111111111111111:34@s.whatsapp.net' })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromThis).toBe(false)
	})

	it('is false when a LID author only collides with our PN digits', () => {
		const stanza = message({ id: 'FT_8', from: GROUP_ID, participant: '5511999999999:34@lid' })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromThis).toBe(false)
	})

	it('is false for someone else, even with the same device number', () => {
		const stanza = message({ id: 'FT_6', from: GROUP_ID, participant: '5511888888888:34@s.whatsapp.net' })
		const { fullMessage } = decodeMessageNode(stanza, MY_ID, MY_LID)
		expect(fullMessage.key.fromMe).toBeFalsy()
		expect(fullMessage.key.fromThis).toBe(false)
	})
})
