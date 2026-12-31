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
import { stringifyMessageIdentity } from '../../Utils/message-identity'
import processMessage from '../../Utils/process-message'

const groupJid = '120363000000000000@g.us'
const participant = '1234567890@lid'
const participantAlt = '1234567890@s.whatsapp.net'

const run = async (
	memberLabel: proto.Message.IProtocolMessage['memberLabel'],
	events = new EventEmitter(),
	id = 'TAG_MSG_1'
) => {
	const updates: BaileysEventMap['group.member-tag.update'][] = []
	events.on('group.member-tag.update', update => updates.push(update))

	const msg: WAMessage = {
		key: { remoteJid: groupJid, participant, participantAlt, fromMe: false, id },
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
			{
				groupId: groupJid,
				label: 'Moderator',
				participant,
				participantAlt,
				labelTimestamp: 1700000000,
				messageTimestamp: 1675888000,
				showAdminBadge: false
			}
		])
	})

	it('emits group.member-tag.update with an empty label when a member removes their tag', async () => {
		expect(await run({ label: '', labelTimestamp: 1700000000 })).toEqual([
			{
				groupId: groupJid,
				label: '',
				participant,
				participantAlt,
				labelTimestamp: 1700000000,
				messageTimestamp: 1675888000,
				showAdminBadge: false
			}
		])
	})

	it('emits group.member-tag.update with an empty label when the label field is absent', async () => {
		expect(await run({ labelTimestamp: 1700000000 })).toEqual([
			{
				groupId: groupJid,
				label: '',
				participant,
				participantAlt,
				labelTimestamp: 1700000000,
				messageTimestamp: 1675888000,
				showAdminBadge: false
			}
		])
	})

	it.each([true, false])('reports showAdminBadge: %s', async showAdminBadge => {
		const [update] = await run({ label: 'Moderator', labelTimestamp: 1700000000, showAdminBadge })
		expect(update).toMatchObject({ label: 'Moderator', showAdminBadge })
	})

	it('reports showAdminBadge as off when the change does not carry it', async () => {
		const [update] = await run(proto.MemberLabel.create({ label: 'Moderator' }))
		expect(update!.showAdminBadge).toBe(false)
	})

	it('does not emit when the protocol message has no memberLabel', async () => {
		expect(await run(undefined)).toEqual([])
	})
})

describe('processMessage: member tags recovered from the primary phone', () => {
	const recover = async (
		recovered: proto.IWebMessageInfo,
		cached?: Partial<WAMessage>,
		events = new EventEmitter()
	) => {
		const emitted: [string, unknown][] = []
		events.on('messages.upsert', event => emitted.push(['messages.upsert', event]))
		events.on('group.member-tag.update', event => emitted.push(['group.member-tag.update', event]))
		const placeholders = new Map<string, unknown>(cached ? [[stringifyMessageIdentity(recovered.key!), cached]] : [])

		await processMessage(
			{
				key: { remoteJid: 'me@s.whatsapp.net', fromMe: true, id: 'PDO_RESPONSE' },
				messageTimestamp: 1700000100,
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
						peerDataOperationRequestResponseMessage: {
							stanzaId: 'PDO_REQUEST',
							peerDataOperationResult: [
								{
									placeholderMessageResendResponse: {
										webMessageInfoBytes: proto.WebMessageInfo.encode(recovered).finish()
									}
								}
							]
						}
					}
				}
			},
			{
				shouldProcessHistoryMsg: false,
				placeholderResendCache: {
					get: <T>(id: string) => placeholders.get(id) as T | undefined,
					set: (id: string, value: unknown) => void placeholders.set(id, value),
					del: (id: string) => void placeholders.delete(id),
					flushAll: () => placeholders.clear()
				},
				ev: events as unknown as BaileysEventEmitter,
				creds: { ...initAuthCreds(), me: { id: 'me@s.whatsapp.net' } } as AuthenticationCreds,
				keyStore: {} as unknown as SignalKeyStoreWithTransaction,
				signalRepository: {} as unknown as SignalRepositoryWithLIDStore,
				logger: P({ level: 'silent' }),
				options: {},
				getMessage: async () => undefined
			}
		)

		return emitted
	}

	const tagChange = (memberLabel: proto.Message.IProtocolMessage['memberLabel']): proto.IWebMessageInfo => ({
		key: { remoteJid: groupJid, participant, fromMe: false, id: 'TAG_MSG_1' },
		messageTimestamp: 1700000000,
		message: {
			protocolMessage: { type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE, memberLabel }
		}
	})

	it.each([
		[true, ''],
		[false, ''],
		[true, 'New'],
		[false, 'New']
	] as const)(
		'does not replay an earlier tag over a same-second edit (phone first: %s, new label: %s)',
		async (phoneFirst, label) => {
			const events = new EventEmitter()
			const labels: string[] = []
			events.on('group.member-tag.update', update => labels.push(update.label))
			const original = { label: 'Old', labelTimestamp: 1700000000 }
			const phone = () => recover(tagChange(original), undefined, events)
			const direct = () => run(original, events)

			await (phoneFirst ? phone() : direct())
			await run({ label, labelTimestamp: original.labelTimestamp }, events, 'TAG_MSG_2')
			await (phoneFirst ? direct() : phone())

			expect(labels).toEqual(['Old', label])
		}
	)

	it('emits the tag after the recovered message, with the address the phone left out', async () => {
		const emitted = await recover(tagChange({ label: 'Moderator' }), {
			key: { remoteJid: groupJid, participant, participantAlt, fromMe: false, id: 'TAG_MSG_1' }
		})

		expect(emitted).toEqual([
			['messages.upsert', expect.objectContaining({ requestId: 'PDO_REQUEST' })],
			[
				'group.member-tag.update',
				{
					groupId: groupJid,
					label: 'Moderator',
					participant,
					participantAlt,
					messageTimestamp: 1700000000,
					showAdminBadge: false
				}
			]
		])
	})

	it('emits an empty label for a removed tag, also without the cached placeholder', async () => {
		const emitted = await recover(tagChange({}))

		expect(emitted[1]).toEqual(['group.member-tag.update', expect.objectContaining({ label: '', participant })])
	})

	it('leaves the time out when the phone sent none', async () => {
		const emitted = await recover({ ...tagChange({ label: 'Moderator' }), messageTimestamp: undefined })

		expect(emitted[1]).toEqual([
			'group.member-tag.update',
			expect.objectContaining({ label: 'Moderator', messageTimestamp: undefined })
		])
	})

	it('emits only the message when it is not a tag change', async () => {
		const emitted = await recover({ ...tagChange({}), message: { conversation: 'hello' } })

		expect(emitted.map(([event]) => event)).toEqual(['messages.upsert'])
	})
})
