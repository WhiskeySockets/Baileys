import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	BaileysEventMap,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import processMessage from '../../Utils/process-message'

const groupJid = '120363000000000000@g.us'
const participant = '1234567890@lid'
const participantAlt = '1234567890@s.whatsapp.net'

const run = async (memberLabel: proto.Message.IProtocolMessage['memberLabel']) => {
	const events = new EventEmitter()
	const updates: BaileysEventMap['group.member-tag.update'][] = []
	events.on('group.member-tag.update', update => updates.push(update))

	const msg: WAMessage = {
		key: { remoteJid: groupJid, participant, participantAlt, fromMe: false, id: 'TAG_MSG_1' },
		message: {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
				memberLabel
			}
		},
		messageTimestamp: 1675888000
	}

	await processMessage(msg, {
		shouldProcessHistoryMsg: false,
		ev: events as unknown as BaileysEventEmitter,
		creds: { ...initAuthCreds(), me: { id: 'me@s.whatsapp.net' } } as AuthenticationCreds,
		// the label change path never touches the key store or the signal repository
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {} as unknown as SignalRepositoryWithLIDStore,
		logger: P({ level: 'silent' }),
		options: {},
		getMessage: async () => undefined
	})

	return updates
}

describe('processMessage: GROUP_MEMBER_LABEL_CHANGE', () => {
	it('emits group.member-tag.update when a member sets a tag', async () => {
		expect(await run({ label: 'Moderator', labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: 'Moderator', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('emits group.member-tag.update with an empty label when a member removes their tag', async () => {
		expect(await run({ label: '', labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: '', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('emits group.member-tag.update with an empty label when the label field is absent', async () => {
		expect(await run({ labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: '', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('does not emit when the protocol message has no memberLabel', async () => {
		expect(await run(undefined)).toEqual([])
	})
})

describe('member tags recovered from the primary phone', () => {
	const setup = (label: string, cached = false) => {
		const ev = new EventEmitter()
		const updates: BaileysEventMap['group.member-tag.update'][] = []
		const upserts: BaileysEventMap['messages.upsert'][] = []
		ev.on('group.member-tag.update', event => updates.push(event))
		ev.on('messages.upsert', event => upserts.push(event))
		const key = { remoteJid: groupJid, participant, fromMe: false, id: 'inner' }
		const tag: WAMessage = {
			key,
			messageTimestamp: 1700000000,
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: { label }
				}
			}
		}
		const cache = () => {
			const items = new Map<string, unknown>()
			return {
				get: <T>(id: string) => items.get(id) as T | undefined,
				set: (id: string, value: unknown) => {
					items.set(id, value)
				},
				del: (id: string) => items.delete(id),
				flushAll: () => items.clear()
			}
		}

		const placeholderResendCache = cache()
		if (cached)
			placeholderResendCache.set(key.id, {
				key: { ...key, participantAlt },
				messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT
			})
		const me = '111@s.whatsapp.net'
		const context: Parameters<typeof processMessage>[1] = {
			ev,
			creds: { ...initAuthCreds(), me: { id: me } },
			keyStore: {} as SignalKeyStoreWithTransaction,
			signalRepository: {} as SignalRepositoryWithLIDStore,
			placeholderResendCache,
			processedMessageCache: cache(),
			shouldProcessHistoryMsg: false,
			options: {},
			logger: P({ level: 'silent' }),
			getMessage: async () => undefined
		}
		const direct = (message = tag) => processMessage(message, context)
		const phone = (id = 'response', inner = tag, fromMe = true) =>
			processMessage(
				{
					key: { remoteJid: me, fromMe, id },
					messageTimestamp: 1700000001,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
							peerDataOperationRequestResponseMessage: {
								stanzaId: 'request',
								peerDataOperationResult: [
									{
										placeholderMessageResendResponse: {
											webMessageInfoBytes: proto.WebMessageInfo.encode(inner).finish()
										}
									}
								]
							}
						}
					}
				},
				context
			)
		return { direct, phone, tag, updates, upserts }
	}

	it.each(['Moderator', ''])('emits a recovered tag %j once and preserves the upsert', async label => {
		const { phone, updates, upserts } = setup(label, true)
		await phone()
		expect(upserts).toMatchObject([{ requestId: 'request', type: 'notify', messages: [{ key: { participantAlt } }] }])
		expect(updates).toEqual([{ groupId: groupJid, label, participant, participantAlt, messageTimestamp: 1700000000 }])
	})
	it('handles repeated responses without a placeholder and a later direct copy', async () => {
		const { phone, direct, updates } = setup('A')
		await Promise.all([phone(), phone('again')])
		expect(updates).toHaveLength(1)
		await direct()
		expect(updates).toHaveLength(1)
	})
	it('deduplicates a cached tag when the direct copy lacks the alternate address', async () => {
		const { phone, direct, updates } = setup('A', true)
		await phone()
		await direct()
		expect(updates).toHaveLength(1)
	})

	it('matches a phone-number resend after the cached LID metadata is consumed', async () => {
		const { phone, tag, updates, upserts } = setup('A', true)
		const copy = { ...tag, key: { ...tag.key, participant: participantAlt } }
		await phone('first', copy)
		await phone('second', copy)
		expect(upserts.map(event => event.messages[0]?.key.participant)).toEqual([participant, participantAlt])
		expect(updates).toHaveLength(1)
	})

	it('learns the alternate address from a direct copy without emitting again', async () => {
		const { direct, phone, tag, updates } = setup('A')
		const pn = '5555555555@s.whatsapp.net'
		await phone('first')
		await direct({ ...tag, key: { ...tag.key, participant: pn, participantAlt: participant } })
		await phone('second', { ...tag, key: { ...tag.key, participant: pn } })
		expect(updates).toHaveLength(1)
	})

	it('serializes concurrent direct and phone copies with different participant addresses', async () => {
		const { direct, phone, tag, updates } = setup('A')
		await Promise.all([
			direct({ ...tag, key: { ...tag.key, participantAlt } }),
			phone('response', { ...tag, key: { ...tag.key, participant: participantAlt } })
		])
		expect(updates).toHaveLength(1)
	})

	it('keeps unrelated participants and groups separate even with the same message ID', async () => {
		const { phone, tag, updates } = setup('A')
		await phone('first')
		await phone('second', { ...tag, key: { ...tag.key, participant: participantAlt } })
		await phone('third', { ...tag, key: { ...tag.key, remoteJid: '111111@g.us' } })
		expect(updates).toHaveLength(3)
	})

	it('does not replay a tag already seen directly', async () => {
		const { phone, direct, updates } = setup('A')
		await direct()
		await phone()
		expect(updates).toHaveLength(1)
	})
	it('ignores non-self responses, non-group tags and unrelated content', async () => {
		const { phone, tag, updates, upserts } = setup('A')
		await phone('foreign', tag, false)
		expect(upserts).toHaveLength(0)
		await phone('chat', { ...tag, key: { ...tag.key, remoteJid: participant } })
		await phone('text', { ...tag, message: { conversation: 'test' } })
		expect(upserts).toHaveLength(2)
		expect(updates).toHaveLength(0)
	})
})
