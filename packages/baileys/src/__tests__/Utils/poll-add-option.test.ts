import { randomBytes } from 'crypto'
import type { WAMessageKey } from '../../Types'
import { messageAssociationTypes } from '../../Types/MessageAssociation'
import { buildPollAddOptionMessage, getPollAddOptionMetaNode } from '../../Utils/group-history'
import { decryptMessageAddon, SECRET_ENC_TYPE } from '../../Utils/message-addon'

const CREATOR_LID = '100000000000001@lid'
const ME_LID = '100000000000009@lid'
const GROUP = '120363000000000001@g.us'
const pollKey: WAMessageKey = { remoteJid: GROUP, fromMe: false, id: '3EB0A1B2C3D4E5F60718', participant: CREATOR_LID }

describe('buildPollAddOptionMessage', () => {
	it('builds a secretEncryptedMessage type 5 envelope decryptable as a poll add-option', async () => {
		const secret = randomBytes(32)
		const message = buildPollAddOptionMessage(pollKey, 'New option', secret, CREATOR_LID, ME_LID)

		expect(Number(message.secretEncryptedMessage?.secretEncType)).toBe(SECRET_ENC_TYPE.POLL_ADD_OPTION)
		expect(message.secretEncryptedMessage?.targetMessageKey).toEqual(pollKey)
		expect(message.secretEncryptedMessage?.encIv).toHaveLength(12)
		expect(Number(message.messageContextInfo?.messageAssociation?.associationType)).toBe(
			messageAssociationTypes.POLL_ADD_OPTION
		)
		expect(message.messageContextInfo?.messageAssociation?.parentMessageKey).toEqual(pollKey)

		const result = await decryptMessageAddon(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'ADDON_1', participant: ME_LID }, message },
			{
				me: { id: '15550000009@s.whatsapp.net', lid: ME_LID },
				getParent: async () => ({ messageSecret: secret })
			}
		)
		expect(result).toMatchObject({ ok: true, kind: 'pollAddOption' })
		if (result.ok && result.kind === 'pollAddOption') {
			// field 121 is newer than protococktail, so the option survives only in the plaintext
			expect(Buffer.from(result.plaintext).includes(Buffer.from('New option'))).toBe(true)
			expect(Buffer.from(result.plaintext).includes(Buffer.from(pollKey.id!))).toBe(true)
		}
	})

	it('derives the add-option meta node from the stored message for retry resends', () => {
		const message = buildPollAddOptionMessage(pollKey, 'New option', randomBytes(32), CREATOR_LID, ME_LID)

		expect(getPollAddOptionMetaNode(message)).toEqual({
			tag: 'meta',
			attrs: { message_association_type: 'poll_add_option', polltype: 'add_option' }
		})
		expect(
			getPollAddOptionMetaNode({
				secretEncryptedMessage: { secretEncType: SECRET_ENC_TYPE.POLL_EDIT }
			} as typeof message)
		).toBeUndefined()
		expect(getPollAddOptionMetaNode({ conversation: 'hi' })).toBeUndefined()
		expect(getPollAddOptionMetaNode(undefined)).toBeUndefined()
	})

	it('rejects a missing poll id or option name', () => {
		const secret = randomBytes(32)
		expect(() => buildPollAddOptionMessage({ ...pollKey, id: '' }, 'x', secret, CREATOR_LID, ME_LID)).toThrow(
			expect.objectContaining({ output: expect.objectContaining({ statusCode: 400 }) })
		)
		expect(() => buildPollAddOptionMessage(pollKey, '', secret, CREATOR_LID, ME_LID)).toThrow(
			expect.objectContaining({ output: expect.objectContaining({ statusCode: 400 }) })
		)
	})
})
