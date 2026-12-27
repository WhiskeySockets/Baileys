import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	BaileysEventEmitter,
	ChatMutation,
	MessageSecretRecord,
	SignalDataTypeMap,
	SignalKeyStore,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { unixTimestampSeconds } from '../../Utils/generics'
import { getMessageSecretKeyId, MessageSecretStore } from '../../Utils/message-secret-store'
import processMessage from '../../Utils/process-message'

const CREATOR_LID = '100000000000001@lid'
const CREATOR_PN = '15550000001@s.whatsapp.net'
const OTHER_LID = '100000000000002@lid'
const OTHER_PN = '15550000002@s.whatsapp.net'
const ADMIN_LID = '100000000000003@lid'
const ME_PN = '15550000009@s.whatsapp.net'
const ME_LID = '100000000000009@lid'
const ME_ID = '15550000009:3@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const OTHER_GROUP = '120363000000000002@g.us'

const silent = P({ level: 'silent' })
const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
}

const pairs = [
	[CREATOR_LID, CREATOR_PN],
	[OTHER_LID, OTHER_PN],
	[ME_LID, ME_PN]
]
const lidMapping = {
	getLIDForPN: async (pn: string) => pairs.find(([, p]) => p === pn.replace(/:\d+@/, '@'))?.[0] ?? null,
	getPNForLID: async (lid: string) => pairs.find(([l]) => l === lid.replace(/:\d+@/, '@'))?.[1] ?? null
}

/** A key store over nested objects with `listIds`, like the bundled stores */
const memoryKeys = (withListIds = true) => {
	const data: { [T in keyof SignalDataTypeMap]?: Record<string, SignalDataTypeMap[T]> } = {}
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket: Record<string, SignalDataTypeMap[typeof type]> = data[type] ?? {}
			return Object.fromEntries(ids.filter(id => bucket[id]).map(id => [id, bucket[id]!]))
		},
		set: async set => {
			for (const type in set) {
				const t = type as keyof SignalDataTypeMap
				const bucket = ((data as Record<string, Record<string, unknown>>)[t] ??= {})
				for (const [id, value] of Object.entries(set[t]!)) {
					if (value) bucket[id] = value
					else delete bucket[id]
				}
			}
		}
	}
	if (withListIds) {
		store.listIds = async function* (type) {
			yield* Object.keys(data[type] ?? {})
		}
	}

	const ids = () => Object.keys(data['message-secret'] ?? {}).sort()
	return { store, data, ids }
}

const secret = Buffer.alloc(32, 7)
const withSecret = (extra: proto.IMessage = { conversation: 'hi' }): proto.IMessage => ({
	...extra,
	messageContextInfo: { messageSecret: secret }
})
const idOf = (key: WAMessageKey) => getMessageSecretKeyId(key, ME_ID)!

const groupMsg = (id: string, participant = CREATOR_LID): WAMessageKey => ({
	remoteJid: GROUP,
	fromMe: false,
	id,
	participant
})

const setup = (withListIds = true) => {
	const keys = memoryKeys(withListIds)
	const store = new MessageSecretStore(keys.store, () => ME_ID, silent, lidMapping)
	return { ...keys, secrets: store }
}

describe('MessageSecretStore.forget', () => {
	it('deletes the record of a message and leaves the others', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1700000000)
		secrets.remember(groupMsg('B'), withSecret(), 1700000000)
		await settle()

		await secrets.forget([groupMsg('A')])
		expect(ids()).toEqual([idOf(groupMsg('B'))])
		expect(await secrets.get(groupMsg('A'))).toBeUndefined()
	})

	it('reaches records stored under the LID/PN alternate of the sender and the 1:1 chat', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A', CREATOR_PN), withSecret())
		secrets.remember({ remoteJid: OTHER_PN, fromMe: false, id: 'D' }, withSecret())
		secrets.remember({ remoteJid: OTHER_PN, fromMe: true, id: 'E' }, withSecret())
		await settle()
		expect(ids()).toHaveLength(3)

		await secrets.forget([
			groupMsg('A', CREATOR_LID),
			{ remoteJid: OTHER_LID, fromMe: false, id: 'D' },
			{ remoteJid: OTHER_LID, fromMe: true, id: 'E' }
		])
		expect(ids()).toEqual([])
	})

	it('deletes every sender with that id in a group when the key has no participant', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A', CREATOR_LID), withSecret())
		secrets.remember(groupMsg('A', OTHER_LID), withSecret())
		secrets.remember(groupMsg('B', CREATOR_LID), withSecret())
		secrets.remember({ ...groupMsg('A'), remoteJid: OTHER_GROUP }, withSecret())
		await settle()
		expect(ids()).toHaveLength(4)
		await settle()

		await secrets.forget([{ remoteJid: GROUP, fromMe: false, id: 'A' }])
		expect(ids()).toEqual([idOf(groupMsg('B')), idOf({ ...groupMsg('A'), remoteJid: OTHER_GROUP })].sort())
	})

	it('is not undone by a write that was queued before it', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret())
		await secrets.forget([groupMsg('A')])
		await settle()
		expect(ids()).toEqual([])
	})

	it('never throws when the key store fails', async () => {
		const failing: SignalKeyStore = {
			get: async () => ({}),
			set: async () => {
				throw new Error('write failed')
			},
			async *listIds() {
				yield idOf(groupMsg('B'))
			}
		}
		const set = jest.spyOn(failing, 'set')
		const s = new MessageSecretStore(failing, () => ME_ID, silent, lidMapping)
		s.remember(groupMsg('A'), withSecret())
		await settle()
		set.mockClear()
		await expect(s.forget([groupMsg('A')])).resolves.toBeUndefined()
		await expect(s.forgetChat(GROUP)).resolves.toBeUndefined()
		// both deletes reached the store and failed there
		expect(set).toHaveBeenCalledTimes(2)
	})
})

describe('MessageSecretStore failed deletes', () => {
	const failingDeletes = () => {
		const keys = setup()
		const set = keys.store.set
		let fail = true
		keys.store.set = async d => {
			const values = Object.values(d['message-secret'] ?? {})
			if (fail && values.some(v => !v)) throw new Error('delete failed')
			return set(d)
		}

		return { ...keys, recover: () => (fail = false) }
	}

	it('keeps a failed delete and retries it with the next flush', async () => {
		const { secrets, ids, recover } = failingDeletes()
		secrets.remember(groupMsg('A'), withSecret())
		secrets.remember(groupMsg('B'), withSecret())
		await settle()

		await secrets.forget([groupMsg('A')])
		expect(ids()).toHaveLength(2)
		// the record is gone for lookups even though the store still has it
		expect(await secrets.get(groupMsg('A'))).toBeUndefined()

		recover()
		await secrets.flush()
		secrets.close()
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})

	it('does not delete a newer record stored after the delete failed', async () => {
		const { secrets, ids, recover } = failingDeletes()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		await settle()
		await secrets.forget([groupMsg('A')])

		secrets.remember(groupMsg('A'), withSecret(), 2000)
		recover()
		await settle()
		await secrets.flush()
		secrets.close()
		expect(ids()).toEqual([idOf(groupMsg('A'))])
		expect(await secrets.get(groupMsg('A'))).toMatchObject({ timestampS: 2000 })
	})
})

describe('MessageSecretStore.forgetChat', () => {
	it('deletes every record of the chat, under both LID and PN forms, and leaves other chats', async () => {
		const { secrets, ids } = setup()
		secrets.remember({ remoteJid: OTHER_PN, fromMe: false, id: 'A' }, withSecret())
		secrets.remember({ remoteJid: OTHER_LID, fromMe: true, id: 'B' }, withSecret())
		secrets.remember(groupMsg('C'), withSecret())
		await settle()

		await secrets.forgetChat(`${OTHER_LID.split('@')[0]}:4@lid`)
		expect(ids()).toEqual([idOf(groupMsg('C'))])
	})

	it('with a range end, keeps messages sent after it', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('OLD'), withSecret(), 1000)
		secrets.remember(groupMsg('EDGE'), withSecret(), 2000)
		secrets.remember(groupMsg('NEW'), withSecret(), 3000)
		secrets.remember(groupMsg('NO_TS'), withSecret())
		await settle()

		await secrets.forgetChat(GROUP, 2000)
		expect(ids()).toEqual([idOf(groupMsg('NEW'))])
	})

	it('with a range end, deletes what it has in memory when the key store cannot be read', async () => {
		const { store, ids } = memoryKeys()
		const secrets = new MessageSecretStore(makeCacheableSignalKeyStore(store), () => ME_ID, silent, lidMapping)
		secrets.remember(groupMsg('OLD'), withSecret(), 1000)
		secrets.remember(groupMsg('NEW'), withSecret(), 3000)
		await settle()

		store.get = async () => {
			throw new Error('read failed')
		}

		await secrets.forgetChat(GROUP, 2000)
		expect(ids()).toEqual([idOf(groupMsg('NEW'))])
	})

	it('with a range end, keeps a message whose send time cannot be read', async () => {
		const { store, secrets, ids } = setup()
		await store.set({ 'message-secret': { [idOf(groupMsg('UNREAD'))]: { secret, timestampS: 3000 } } })
		secrets.remember(groupMsg('OLD'), withSecret(), 1000)
		secrets.remember({ ...groupMsg('OTHER'), remoteJid: OTHER_GROUP }, withSecret(), 1000)
		await settle()

		store.get = async () => {
			throw new Error('read failed')
		}

		await Promise.all([secrets.forgetChat(GROUP, 2000), secrets.forgetChat(OTHER_GROUP)])
		expect(ids()).toEqual([idOf(groupMsg('UNREAD'))])
	})

	it('scans the key store once for chats deleted together', async () => {
		const { secrets, ids, store } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		secrets.remember({ ...groupMsg('B'), remoteJid: OTHER_GROUP }, withSecret(), 1000)
		secrets.remember({ remoteJid: OTHER_LID, fromMe: false, id: 'C' }, withSecret(), 1000)
		await settle()

		const listIds = jest.spyOn(store, 'listIds')
		await Promise.all([secrets.forgetChat(GROUP, 500), secrets.forgetChat(OTHER_GROUP), secrets.forgetChat(GROUP)])
		expect(listIds).toHaveBeenCalledTimes(1)
		expect(ids()).toEqual([idOf({ remoteJid: OTHER_LID, fromMe: false, id: 'C' })])
	})

	it('without listIds, still drops what is in memory', async () => {
		const { secrets, ids, store } = setup(false)
		secrets.remember(groupMsg('A'), withSecret())
		await settle()
		expect(ids()).toHaveLength(1)

		await secrets.forgetChat(GROUP)
		expect(ids()).toEqual([])

		// a record only in the key store is out of reach without listIds
		const fresh = new MessageSecretStore(store, () => ME_ID, silent, lidMapping)
		secrets.remember(groupMsg('B'), withSecret())
		await settle()
		await fresh.forgetChat(GROUP)
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})
})

describe('MessageSecretStore.applySyncAction', () => {
	const mutation = (index: string[], value: proto.ISyncActionValue): ChatMutation => ({
		index,
		syncAction: { value }
	})

	it('deleteMessageForMe deletes that message', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret())
		secrets.remember(groupMsg('B'), withSecret())
		await settle()

		await secrets.applySyncAction(
			mutation(['deleteMessageForMe', GROUP, 'A', '0', CREATOR_LID], { deleteMessageForMeAction: {} })
		)
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})

	it('clearChat deletes the chat up to the end of its message range', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		secrets.remember(groupMsg('B'), withSecret(), 3000)
		await settle()

		await secrets.applySyncAction(
			mutation(['clearChat', GROUP, '1', '0'], { clearChatAction: { messageRange: { lastMessageTimestamp: 2000 } } })
		)
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})

	it('clearChat that keeps starred messages deletes nothing', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		await settle()

		await secrets.applySyncAction(
			mutation(['clearChat', GROUP, '0', '0'], { clearChatAction: { messageRange: { lastMessageTimestamp: 2000 } } })
		)
		expect(ids()).toEqual([idOf(groupMsg('A'))])
	})

	it('clearChat with only lastSystemMessageTimestamp keeps messages sent after it', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		secrets.remember(groupMsg('B'), withSecret(), 3000)
		await settle()

		await secrets.applySyncAction(
			mutation(['clearChat', GROUP, '1', '0'], {
				clearChatAction: { messageRange: { lastSystemMessageTimestamp: 2000 } }
			})
		)
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})

	it('deleteChat deletes the chat', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret(), 1000)
		secrets.remember({ ...groupMsg('B'), remoteJid: OTHER_GROUP }, withSecret(), 1000)
		await settle()

		await secrets.applySyncAction(mutation(['deleteChat', GROUP, '1'], { deleteChatAction: {} }))
		expect(ids()).toEqual([idOf({ ...groupMsg('B'), remoteJid: OTHER_GROUP })])
	})

	it('ignores other actions', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret())
		await settle()

		await secrets.applySyncAction(mutation(['archive', GROUP], { archiveChatAction: { archived: true } }))
		await secrets.applySyncAction(mutation(['star', GROUP, 'A', '0', '0', '1'], { starAction: { starred: true } }))
		expect(ids()).toHaveLength(1)
	})
})

describe('expiry of disappearing messages and statuses', () => {
	it('records the expiry from the disappearing timer and keeps no expiry otherwise', async () => {
		const { secrets, data } = setup()
		secrets.remember(
			groupMsg('EPH'),
			withSecret({ extendedTextMessage: { text: 'hi', contextInfo: { expiration: 86400 } } }),
			1000
		)
		secrets.remember(groupMsg('KEEP'), withSecret(), 1000)
		secrets.remember(
			{ remoteJid: 'status@broadcast', fromMe: false, id: 'S', participant: CREATOR_LID },
			withSecret(),
			1000
		)
		await settle()

		const records = data['message-secret'] as Record<string, MessageSecretRecord>
		expect(records[idOf(groupMsg('EPH'))]!.expiresAtS).toBe(1000 + 86400)
		expect(records[idOf(groupMsg('KEEP'))]!.expiresAtS).toBeUndefined()
		expect(
			records[idOf({ remoteJid: 'status@broadcast', fromMe: false, id: 'S', participant: CREATOR_LID })]!.expiresAtS
		).toBe(1000 + 24 * 60 * 60)
	})

	it('uses the history sync ephemeral duration', async () => {
		const { secrets, data } = setup()
		secrets.rememberMessages([
			{ key: groupMsg('H'), message: withSecret(), messageTimestamp: 1000, ephemeralDuration: 604800 }
		])
		await settle()
		expect((data['message-secret'] as Record<string, MessageSecretRecord>)[idOf(groupMsg('H'))]!.expiresAtS).toBe(
			1000 + 604800
		)
	})

	it('treats an expired record as gone and deletes it on lookup', async () => {
		const { secrets, ids, store } = setup()
		const now = unixTimestampSeconds()
		secrets.remember(
			groupMsg('OLD'),
			withSecret({ extendedTextMessage: { text: 'hi', contextInfo: { expiration: 60 } } }),
			now - 120
		)
		secrets.remember(
			groupMsg('LIVE'),
			withSecret({ extendedTextMessage: { text: 'hi', contextInfo: { expiration: 600 } } }),
			now - 120
		)
		await settle()

		const fresh = new MessageSecretStore(store, () => ME_ID, silent, lidMapping)
		expect(await fresh.get(groupMsg('OLD'))).toBeUndefined()
		expect(await fresh.get(groupMsg('LIVE'))).toBeDefined()
		await settle()
		expect(ids()).toEqual([idOf(groupMsg('LIVE'))])
	})

	it('does not age out messages without a timer', async () => {
		const { secrets } = setup()
		secrets.remember(groupMsg('ANCIENT'), withSecret(), 1)
		await settle()
		expect(await secrets.get(groupMsg('ANCIENT'))).toBeDefined()
	})
})

describe('processMessage deletes the secret of a revoked message', () => {
	const creds = { ...initAuthCreds(), me: { id: ME_ID, lid: ME_LID, name: 'me' } }
	const run = (message: WAMessage, secrets: MessageSecretStore) =>
		processMessage(message, {
			shouldProcessHistoryMsg: false,
			ev: new EventEmitter() as unknown as BaileysEventEmitter,
			creds,
			keyStore: {} as never,
			signalRepository: { lidMapping } as never,
			logger: silent,
			options: {},
			getMessage: async () => undefined,
			messageSecretStore: secrets
		})
	const revoke = (key: proto.IMessageKey): proto.IMessage => ({
		protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key }
	})

	it('when the sender revokes their own message', async () => {
		const { secrets, ids } = setup()
		secrets.remember(groupMsg('A'), withSecret())
		secrets.remember(groupMsg('B'), withSecret())
		await settle()

		await run(
			{
				key: { remoteJid: GROUP, fromMe: false, id: 'REVOKE_1', participant: CREATOR_LID },
				message: revoke({ remoteJid: GROUP, fromMe: true, id: 'A' }),
				messageTimestamp: 1700000000
			},
			secrets
		)
		await settle()
		expect(ids()).toEqual([idOf(groupMsg('B'))])
	})

	it('when an admin revokes someone else, or our, message', async () => {
		const { secrets, ids } = setup()
		const mine: WAMessageKey = { remoteJid: GROUP, fromMe: true, id: 'MINE' }
		secrets.remember(groupMsg('A', CREATOR_PN), withSecret())
		secrets.remember(mine, withSecret())
		await settle()

		const adminKey = { remoteJid: GROUP, fromMe: false, participant: ADMIN_LID }
		await run(
			{
				key: { ...adminKey, id: 'R1' },
				message: revoke({ remoteJid: GROUP, fromMe: false, id: 'A', participant: CREATOR_LID })
			},
			secrets
		)
		await run(
			{
				key: { ...adminKey, id: 'R2' },
				message: revoke({ remoteJid: GROUP, fromMe: false, id: 'MINE', participant: ME_LID })
			},
			secrets
		)
		await settle()
		expect(ids()).toEqual([])
	})

	it('in a 1:1 chat, and when we revoke from another device', async () => {
		const { secrets, ids } = setup()
		const theirs: WAMessageKey = { remoteJid: OTHER_LID, fromMe: false, id: 'T' }
		const ours: WAMessageKey = { remoteJid: OTHER_LID, fromMe: true, id: 'O' }
		secrets.remember(theirs, withSecret())
		secrets.remember(ours, withSecret())
		await settle()

		await run(
			{ key: { remoteJid: OTHER_LID, fromMe: false, id: 'R1' }, message: revoke({ ...theirs, fromMe: true }) },
			secrets
		)
		await run({ key: { remoteJid: OTHER_LID, fromMe: true, id: 'R2' }, message: revoke(ours) }, secrets)
		await settle()
		expect(ids()).toEqual([])
	})
})
