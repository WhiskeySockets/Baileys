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
