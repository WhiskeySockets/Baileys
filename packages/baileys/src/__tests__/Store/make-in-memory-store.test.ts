import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { createHash } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import { makeInMemoryStore, waChatKey, waLabelAssociationKey, waMessageID } from '../../Store/make-in-memory-store'
import type { Chat } from '../../Types/Chat'
import type { BaileysEventEmitter, BaileysEventMap } from '../../Types/Events'
import type { GroupMetadata } from '../../Types/GroupMetadata'
import { LabelAssociationType } from '../../Types/LabelAssociation'
import type { WAMessage } from '../../Types/Message'

const makeEmitter = (): BaileysEventEmitter => {
	const listeners = new Map<string, Set<(arg: never) => void>>()
	return {
		on: (event, listener) => {
			const set = listeners.get(event) ?? new Set()
			set.add(listener)
			listeners.set(event, set)
		},
		off: (event, listener) => {
			listeners.get(event)?.delete(listener)
		},
		removeAllListeners: event => {
			listeners.delete(event)
		},
		emit: (event, arg) => {
			const set = listeners.get(event)
			if (!set?.size) return false
			for (const listener of [...set]) listener(arg as never)
			return true
		}
	}
}

const emit = <T extends keyof BaileysEventMap>(ev: BaileysEventEmitter, event: T, arg: BaileysEventMap[T]) =>
	ev.emit(event, arg)

const tick = () => new Promise(resolve => setImmediate(resolve))

const chat = (id: string, fields: Partial<Chat> = {}): Chat => ({ id, conversationTimestamp: 100, ...fields })

const message = (id: string, remoteJid: string, timestamp = 100): WAMessage => ({
	key: { id, remoteJid, fromMe: false },
	messageTimestamp: timestamp,
	message: { conversation: `text ${id}` }
})

const group = (id: string): GroupMetadata => ({
	id,
	owner: '111@s.whatsapp.net',
	subject: 'group',
	participants: [{ id: '111@s.whatsapp.net' }]
})

describe('waChatKey / waMessageID / waLabelAssociationKey', () => {
	it('orders pinned first, archived last, newest conversation first', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'chats.upsert', [
			chat('old@s.whatsapp.net', { conversationTimestamp: 10 }),
			chat('archived@s.whatsapp.net', { conversationTimestamp: 999, archived: true }),
			chat('pinned@s.whatsapp.net', { conversationTimestamp: 1, pinned: 1 }),
			chat('new@s.whatsapp.net', { conversationTimestamp: 20 })
		])
		expect(store.chats.all().map(c => c.id)).toEqual([
			'pinned@s.whatsapp.net',
			'new@s.whatsapp.net',
			'old@s.whatsapp.net',
			'archived@s.whatsapp.net'
		])
		expect(waChatKey(false).key(chat('a@s.whatsapp.net'))).not.toContain('undefined')
	})

	it('derives message and label association keys', () => {
		expect(waMessageID(message('m1', 'a@s.whatsapp.net'))).toBe('m1')
		expect(waLabelAssociationKey.key({ type: LabelAssociationType.Chat, chatId: 'c', labelId: '1' })).toBe('c1')
		expect(
			waLabelAssociationKey.key({ type: LabelAssociationType.Message, chatId: 'c', messageId: 'm', labelId: '1' })
		).toBe('cm1')
	})
})

describe('makeInMemoryStore', () => {
	it('tracks connection state, presence and chats through their events', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'connection.update', { connection: 'open' })
		expect(store.state.connection).toBe('open')

		emit(ev, 'chats.upsert', [chat('a@s.whatsapp.net', { unreadCount: 1 })])
		emit(ev, 'chats.update', [{ id: 'a@s.whatsapp.net', unreadCount: 2 }])
		expect(store.chats.get('a@s.whatsapp.net')!.unreadCount).toBe(3)

		emit(ev, 'presence.update', {
			id: 'a@s.whatsapp.net',
			presences: { 'a@s.whatsapp.net': { lastKnownPresence: 'composing' } }
		})
		expect(store.presences['a@s.whatsapp.net']!['a@s.whatsapp.net']!.lastKnownPresence).toBe('composing')

		emit(ev, 'chats.delete', ['a@s.whatsapp.net'])
		expect(store.chats.get('a@s.whatsapp.net')).toBeUndefined()
	})

	it('applies history sync, clears on the latest chunk and merges on-demand', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'chats.upsert', [chat('stale@s.whatsapp.net')])
		emit(ev, 'messaging-history.set', {
			chats: [chat('a@s.whatsapp.net')],
			contacts: [{ id: 'a@s.whatsapp.net', name: 'A' }],
			// newest first, as history sync delivers them
			messages: [message('m2', 'a@s.whatsapp.net', 20), message('m1', 'a@s.whatsapp.net', 10)],
			isLatest: true
		})
		expect(store.chats.get('stale@s.whatsapp.net')).toBeUndefined()
		expect(store.contacts['a@s.whatsapp.net']!.name).toBe('A')
		expect(store.messages['a@s.whatsapp.net']!.array.map(m => m.key.id)).toEqual(['m1', 'm2'])

		// On-demand history merges in without clearing what is already stored.
		emit(ev, 'messaging-history.set', {
			chats: [chat('b@s.whatsapp.net')],
			contacts: [],
			messages: [message('m0', 'a@s.whatsapp.net', 5)],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})
		expect(store.chats.get('a@s.whatsapp.net')).toBeDefined()
		expect(store.chats.get('b@s.whatsapp.net')).toBeDefined()
		expect((await store.loadMessages('a@s.whatsapp.net', 10)).map(m => m.key.id)).toEqual(['m0', 'm1', 'm2'])
	})

	it('stores notified messages and creates the chat when missing', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'messages.upsert', { messages: [message('m1', 'a@s.whatsapp.net', 42)], type: 'notify' })
		expect(store.chats.get('a@s.whatsapp.net')!.conversationTimestamp).toBe(42)
		expect((await store.loadMessage('a@s.whatsapp.net', 'm1'))!.message!.conversation).toBe('text m1')
		expect((await store.mostRecentMessage('a@s.whatsapp.net'))!.key.id).toBe('m1')
	})

	it('applies message updates without regressing status, plus reactions and receipts', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const stored = message('m1', 'a@s.whatsapp.net')
		stored.status = proto.WebMessageInfo.Status.READ
		emit(ev, 'messages.upsert', { messages: [stored], type: 'append' })

		emit(ev, 'messages.update', [
			{
				key: stored.key,
				update: { status: proto.WebMessageInfo.Status.DELIVERY_ACK, message: { conversation: 'edited' } }
			}
		])
		const loaded = await store.loadMessage('a@s.whatsapp.net', 'm1')
		expect(loaded!.status).toBe(proto.WebMessageInfo.Status.READ)
		expect(loaded!.message!.conversation).toBe('edited')

		emit(ev, 'messages.reaction', [
			{ key: stored.key, reaction: { key: { id: 'r1', remoteJid: 'a@s.whatsapp.net', fromMe: false }, text: '+1' } }
		])
		expect(loaded!.reactions).toHaveLength(1)

		emit(ev, 'message-receipt.update', [
			{ key: stored.key, receipt: { userJid: 'a@s.whatsapp.net', receiptTimestamp: 123 } }
		])
		expect(await store.fetchMessageReceipts(stored.key)).toHaveLength(1)

		emit(ev, 'messages.delete', { keys: [stored.key] })
		expect(await store.loadMessage('a@s.whatsapp.net', 'm1')).toBeUndefined()
	})

	it('loads messages around a cursor', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'messages.upsert', {
			messages: ['m1', 'm2', 'm3', 'm4'].map((id, i) => message(id, 'a@s.whatsapp.net', i)),
			type: 'append'
		})

		const ids = (list: WAMessage[]) => list.map(m => m.key.id)
		expect(ids(await store.loadMessages('a@s.whatsapp.net', 2))).toEqual(['m3', 'm4'])
		expect(ids(await store.loadMessages('a@s.whatsapp.net', 2, { before: { id: 'm3' } }))).toEqual(['m1', 'm2'])
		expect(ids(await store.loadMessages('a@s.whatsapp.net', 1, { after: { id: 'm2' } }))).toEqual(['m3'])
		expect(await store.loadMessages('a@s.whatsapp.net', 2, { before: { id: 'missing' } })).toEqual([])
	})

	it('updates contacts, resolving hash ids and changed profile pictures', async () => {
		const profilePictureUrl = jest.fn(async () => 'https://example.invalid/pic.jpg')
		const store = makeInMemoryStore({
			socket: { profilePictureUrl, groupMetadata: async () => undefined }
		})
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'contacts.upsert', [{ id: '1234@s.whatsapp.net', name: 'A' }])
		emit(ev, 'contacts.update', [{ id: '1234@s.whatsapp.net', notify: 'a-notify', imgUrl: 'changed' }])
		await tick()
		expect(store.contacts['1234@s.whatsapp.net']!.notify).toBe('a-notify')
		expect(store.contacts['1234@s.whatsapp.net']!.imgUrl).toBe('https://example.invalid/pic.jpg')

		const hash = createHash('md5').update('1234WA_ADD_NOTIF', 'utf8').digest('base64').slice(0, 3)
		emit(ev, 'contacts.update', [{ id: hash, status: 'busy' }])
		await tick()
		expect(store.contacts['1234@s.whatsapp.net']!.status).toBe('busy')

		emit(ev, 'contacts.update', [{ id: '1234@s.whatsapp.net', imgUrl: 'removed' }])
		await tick()
		expect(store.contacts['1234@s.whatsapp.net']!.imgUrl).toBeUndefined()
	})

	it('tracks groups and participant changes', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'groups.upsert', [group('g@g.us')])
		emit(ev, 'groups.update', [{ id: 'g@g.us', subject: 'renamed' }])
		expect(store.groupMetadata['g@g.us']!.subject).toBe('renamed')

		emit(ev, 'group-participants.update', {
			id: 'g@g.us',
			author: '111@s.whatsapp.net',
			participants: [{ id: '222@s.whatsapp.net' }],
			action: 'add'
		})
		emit(ev, 'group-participants.update', {
			id: 'g@g.us',
			author: '111@s.whatsapp.net',
			participants: [{ id: '222@s.whatsapp.net' }],
			action: 'promote'
		})
		const participants = store.groupMetadata['g@g.us']!.participants
		expect(participants).toHaveLength(2)
		expect(participants.find(p => p.id === '222@s.whatsapp.net')!.admin).toBe('admin')

		emit(ev, 'group-participants.update', {
			id: 'g@g.us',
			author: '111@s.whatsapp.net',
			participants: [{ id: '222@s.whatsapp.net' }],
			action: 'remove'
		})
		expect(store.groupMetadata['g@g.us']!.participants).toHaveLength(1)
	})

	it('tracks labels and their associations', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'labels.edit', { id: '1', name: 'new', color: 0, deleted: false })
		emit(ev, 'labels.association', {
			type: 'add',
			association: { type: LabelAssociationType.Chat, chatId: 'a@s.whatsapp.net', labelId: '1' }
		})
		emit(ev, 'labels.association', {
			type: 'add',
			association: { type: LabelAssociationType.Message, chatId: 'a@s.whatsapp.net', messageId: 'm1', labelId: '1' }
		})
		expect(store.getLabels().findById('1')!.name).toBe('new')
		expect(store.getChatLabels('a@s.whatsapp.net')).toHaveLength(2)
		expect(store.getMessageLabels('m1')).toEqual(['1'])

		emit(ev, 'labels.association', {
			type: 'remove',
			association: { type: LabelAssociationType.Chat, chatId: 'a@s.whatsapp.net', labelId: '1' }
		})
		expect(store.getChatLabels('a@s.whatsapp.net')).toHaveLength(1)

		emit(ev, 'labels.edit', { id: '1', name: 'new', color: 0, deleted: true })
		expect(store.getLabels().findById('1')).toBeUndefined()
	})

	it('accumulates newsletter activity', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)

		emit(ev, 'newsletter.reaction', { id: 'n@newsletter', server_id: '10', reaction: { code: '+1', count: 3 } })
		emit(ev, 'newsletter.view', { id: 'n@newsletter', server_id: '10', count: 55 })
		emit(ev, 'newsletter-participants.update', {
			id: 'n@newsletter',
			author: '111@s.whatsapp.net',
			user: '222@s.whatsapp.net',
			new_role: 'ADMIN',
			action: 'promote'
		})
		emit(ev, 'newsletter-settings.update', { id: 'n@newsletter', update: { mute: 'ON' } })

		const newsletter = store.newsletters['n@newsletter']!
		expect(newsletter.reactions['10']!.count).toBe(3)
		expect(newsletter.views['10']).toBe(55)
		expect(newsletter.participants).toHaveLength(1)
		expect(newsletter.settings).toEqual({ mute: 'ON' })
	})

	it('fetches and caches image urls and group metadata through the socket', async () => {
		const profilePictureUrl = jest.fn(async () => 'https://example.invalid/pic.jpg')
		const groupMetadata = jest.fn(async (jid: string) => group(jid))
		const store = makeInMemoryStore({ socket: { profilePictureUrl, groupMetadata } })
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'contacts.upsert', [{ id: 'a@s.whatsapp.net' }])

		expect(await store.fetchImageUrl('a@s.whatsapp.net')).toBe('https://example.invalid/pic.jpg')
		expect(await store.fetchImageUrl('a@s.whatsapp.net')).toBe('https://example.invalid/pic.jpg')
		expect(profilePictureUrl).toHaveBeenCalledTimes(1)

		expect((await store.fetchGroupMetadata('g@g.us'))!.subject).toBe('group')
		expect(await store.fetchGroupMetadata('g@g.us')).toBeDefined()
		expect(groupMetadata).toHaveBeenCalledTimes(1)
	})

	it('resolves PN and LID addressing to the same message list', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		const stored = message('m1', pn)
		stored.key.remoteJidAlt = lid
		emit(ev, 'messages.upsert', { messages: [stored], type: 'append' })

		expect((await store.loadMessage(pn, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessage(lid, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessages(pn, 10)).map(m => m.key.id)).toEqual(['m1'])
		expect((await store.mostRecentMessage(pn))!.key.id).toBe('m1')

		// Updates and deletions addressed by either form reach the message.
		emit(ev, 'messages.update', [
			{ key: { id: 'm1', remoteJid: pn, fromMe: false }, update: { message: { conversation: 'edited' } } }
		])
		expect((await store.loadMessage(lid, 'm1'))!.message!.conversation).toBe('edited')

		emit(ev, 'messages.delete', { keys: [{ id: 'm1', remoteJid: pn, fromMe: false }] })
		expect(await store.loadMessage(lid, 'm1')).toBeUndefined()
	})

	it('merges lists stored under both addressings once the alias is known', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		emit(ev, 'messages.upsert', {
			messages: [message('m1', pn, 10), message('m2', lid, 20)],
			type: 'append'
		})
		const both = message('m3', pn, 30)
		both.key.remoteJidAlt = lid
		emit(ev, 'messages.upsert', { messages: [both], type: 'append' })

		expect((await store.loadMessages(pn, 10)).map(m => m.key.id)).toEqual(['m1', 'm2', 'm3'])
		expect((await store.loadMessages(lid, 10)).map(m => m.key.id)).toEqual(['m1', 'm2', 'm3'])

		emit(ev, 'chats.delete', [pn])
		expect(await store.loadMessage(lid, 'm1')).toBeUndefined()
	})

	it('keeps live receipts and reactions from the dropped copy when joining PN and LID lists', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		// Both addressings hold m1 before the alias is known; only the LID
		// copy carries a live receipt and reaction.
		const lidCopy = message('m1', lid, 20)
		lidCopy.message = { conversation: 'lid copy' }
		emit(ev, 'messages.upsert', {
			messages: [message('m1', pn, 20), lidCopy, message('m2', lid, 30), message('m3', pn, 40)],
			type: 'append'
		})
		emit(ev, 'message-receipt.update', [
			{
				key: { id: 'm1', remoteJid: pn, fromMe: false },
				receipt: { userJid: 'b@s.whatsapp.net', receiptTimestamp: 10 }
			},
			{ key: { id: 'm1', remoteJid: lid, fromMe: false }, receipt: { userJid: 'b@s.whatsapp.net', readTimestamp: 20 } },
			{ key: { id: 'm1', remoteJid: lid, fromMe: false }, receipt: { userJid: 'c@s.whatsapp.net', readTimestamp: 21 } }
		])
		emit(ev, 'messages.reaction', [
			{
				key: { id: 'm1', remoteJid: lid, fromMe: false },
				reaction: { key: { id: 'r1', remoteJid: lid, fromMe: false }, text: '+1' }
			}
		])

		const both = message('m4', pn, 50)
		both.key.remoteJidAlt = lid
		emit(ev, 'messages.upsert', { messages: [both], type: 'append' })

		expect((await store.loadMessages(pn, 10)).map(m => m.key.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
		const loaded = await store.loadMessage(lid, 'm1')
		expect(loaded!.message!.conversation).toBe('text m1')
		expect(loaded!.userReceipt).toEqual([
			{ userJid: 'b@s.whatsapp.net', readTimestamp: 20, receiptTimestamp: 10 },
			{ userJid: 'c@s.whatsapp.net', readTimestamp: 21 }
		])
		expect(loaded!.reactions).toEqual([{ key: { id: 'r1', remoteJid: lid, fromMe: false }, text: '+1' }])
	})

	it('deletes a mixed LID-only and PN-with-alternate batch after the lists join', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		// Both addressings hold m1 before the alias is known.
		emit(ev, 'messages.upsert', {
			messages: [message('m1', pn, 10), message('m1', lid, 10), message('m2', pn, 20), message('m3', pn, 30)],
			type: 'append'
		})

		// The second key registers the alias and merges the LID list into
		// the PN list, so the first key's group must be resolved again.
		emit(ev, 'messages.delete', {
			keys: [
				{ id: 'm1', remoteJid: lid, fromMe: false },
				{ id: 'm2', remoteJid: pn, remoteJidAlt: lid, fromMe: false }
			]
		})

		expect((await store.loadMessages(pn, 10)).map(m => m.key.id)).toEqual(['m3'])
		expect((await store.loadMessages(lid, 10)).map(m => m.key.id)).toEqual(['m3'])
		expect(await store.loadMessage(pn, 'm1')).toBeUndefined()
		expect(await store.loadMessage(lid, 'm2')).toBeUndefined()
	})

	it('does not create a second chat when a notification resolves through a PN/LID alias', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		emit(ev, 'messaging-history.set', {
			chats: [chat(pn)],
			contacts: [],
			messages: [],
			isLatest: true,
			lidPnMappings: [{ pn, lid }]
		})

		emit(ev, 'messages.upsert', { messages: [message('m1', pn, 42)], type: 'notify' })
		expect(store.chats.all().map(c => c.id)).toEqual([pn])
		expect((await store.loadMessage(pn, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessage(lid, 'm1'))!.key.id).toBe('m1')
	})

	it('chats.delete removes the chat record under either addressing', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		emit(ev, 'messaging-history.set', {
			chats: [chat(lid)],
			contacts: [],
			messages: [message('m1', lid, 10)],
			isLatest: true,
			lidPnMappings: [{ pn, lid }]
		})

		// The chat sits under its LID form; deleting by PN removes it too.
		emit(ev, 'chats.delete', [pn])
		expect(store.chats.all()).toEqual([])
		expect(await store.loadMessage(lid, 'm1')).toBeUndefined()
		expect(await store.loadMessage(pn, 'm1')).toBeUndefined()

		// And a chat under its PN form goes when deleted by LID.
		const stored = message('m2', pn, 20)
		stored.key.remoteJidAlt = lid
		emit(ev, 'messages.upsert', { messages: [stored], type: 'append' })
		emit(ev, 'chats.upsert', [chat(pn)])
		emit(ev, 'chats.delete', [lid])
		expect(store.chats.all()).toEqual([])
		expect(await store.loadMessage(pn, 'm2')).toBeUndefined()
	})

	it('merges an on-demand history slice into chronological order', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const jid = 'a@s.whatsapp.net'
		emit(ev, 'messages.upsert', {
			messages: [message('m1', jid, 10), message('m4', jid, 40)],
			type: 'append'
		})

		// Newest first, interleaving with what is already stored.
		emit(ev, 'messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [message('m3', jid, 30), message('m2', jid, 20)],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})
		expect((await store.loadMessages(jid, 10)).map(m => m.key.id)).toEqual(['m1', 'm2', 'm3', 'm4'])

		// A redelivered message replaces the stored copy instead of duplicating.
		const edited = message('m3', jid, 30)
		edited.message = { conversation: 'edited m3' }
		emit(ev, 'messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [edited],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})
		const loaded = await store.loadMessages(jid, 10)
		expect(loaded.map(m => m.key.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
		expect(loaded[2]!.message!.conversation).toBe('edited m3')
	})

	it('keeps live receipts and reactions when on-demand history overlaps a stored message', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const jid = 'a@s.whatsapp.net'
		const live = message('m1', jid, 10)
		emit(ev, 'messages.upsert', { messages: [live], type: 'notify' })
		emit(ev, 'message-receipt.update', [{ key: live.key, receipt: { userJid: 'b@s.whatsapp.net', readTimestamp: 20 } }])
		emit(ev, 'messages.reaction', [
			{ key: live.key, reaction: { key: { id: 'r1', remoteJid: jid, fromMe: false }, text: '+1' } }
		])
		expect(await store.fetchMessageReceipts(live.key)).toHaveLength(1)

		const historyCopy = message('m1', jid, 10)
		historyCopy.message = { conversation: 'edited in history' }
		emit(ev, 'messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [historyCopy],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})

		const loaded = await store.loadMessage(jid, 'm1')
		expect(loaded!.message!.conversation).toBe('edited in history')
		expect(await store.fetchMessageReceipts(live.key)).toEqual([
			expect.objectContaining({ userJid: 'b@s.whatsapp.net' })
		])
		expect(loaded!.reactions).toHaveLength(1)
	})

	it('merges history receipts and reactions field by field without erasing live fields', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const jid = 'a@s.whatsapp.net'
		const live = message('m1', jid, 10)
		emit(ev, 'messages.upsert', { messages: [live], type: 'notify' })
		emit(ev, 'message-receipt.update', [{ key: live.key, receipt: { userJid: 'b@s.whatsapp.net', readTimestamp: 20 } }])
		emit(ev, 'messages.reaction', [
			{ key: live.key, reaction: { key: { id: 'r1', remoteJid: jid, fromMe: false }, text: '+1' } }
		])

		// The history copy carries the content and a receipt for the same
		// recipient holding only the delivery timestamp, plus a reaction
		// from the same author holding only its timestamp.
		const historyCopy = message('m1', jid, 10)
		historyCopy.message = { conversation: 'edited in history' }
		historyCopy.userReceipt = [
			{ userJid: 'b@s.whatsapp.net', receiptTimestamp: 10 },
			{ userJid: 'c@s.whatsapp.net', receiptTimestamp: 11 }
		]
		historyCopy.reactions = [{ key: { id: 'r1', remoteJid: jid, fromMe: false }, senderTimestampMs: 99 }]
		emit(ev, 'messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [historyCopy],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})

		const loaded = await store.loadMessage(jid, 'm1')
		expect(loaded!.message!.conversation).toBe('edited in history')
		expect(await store.fetchMessageReceipts(live.key)).toEqual([
			{ userJid: 'b@s.whatsapp.net', readTimestamp: 20, receiptTimestamp: 10 },
			{ userJid: 'c@s.whatsapp.net', receiptTimestamp: 11 }
		])
		expect(loaded!.reactions).toEqual([
			{ key: { id: 'r1', remoteJid: jid, fromMe: false }, text: '+1', senderTimestampMs: 99 }
		])
	})

	it('keeps stored receipt device lists when a decoded receipt carries empty ones', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const jid = 'a@s.whatsapp.net'
		const live = message('m1', jid, 10)
		live.userReceipt = [
			{
				userJid: 'b@s.whatsapp.net',
				readTimestamp: 20,
				pendingDeviceJid: ['b:1@s.whatsapp.net'],
				deliveredDeviceJid: ['b:2@s.whatsapp.net']
			}
		]
		emit(ev, 'messages.upsert', { messages: [live], type: 'notify' })

		// A receipt that went through protobuf decode carries empty device
		// lists; they must not erase the stored ones, while its other
		// fields still merge and a non-empty list still replaces.
		const decoded = proto.UserReceipt.decode(
			proto.UserReceipt.encode({ userJid: 'b@s.whatsapp.net', receiptTimestamp: 30 }).finish()
		)
		expect(decoded.pendingDeviceJid).toEqual([])
		const historyCopy = message('m1', jid, 10)
		historyCopy.userReceipt = [decoded]
		emit(ev, 'messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [historyCopy],
			isLatest: true,
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})
		const mergedReceipt = (await store.fetchMessageReceipts(live.key))![0]!
		expect(mergedReceipt.userJid).toBe('b@s.whatsapp.net')
		expect(mergedReceipt.readTimestamp).toBe(20)
		expect(Number(mergedReceipt.receiptTimestamp)).toBe(30)
		expect(mergedReceipt.pendingDeviceJid).toEqual(['b:1@s.whatsapp.net'])
		expect(mergedReceipt.deliveredDeviceJid).toEqual(['b:2@s.whatsapp.net'])

		const replacement = message('m1', jid, 10)
		replacement.userReceipt = [{ userJid: 'b@s.whatsapp.net', pendingDeviceJid: ['b:3@s.whatsapp.net'] }]
		emit(ev, 'messages.upsert', { messages: [replacement], type: 'append' })
		expect((await store.fetchMessageReceipts(live.key))![0]!.pendingDeviceJid).toEqual(['b:3@s.whatsapp.net'])
		expect((await store.fetchMessageReceipts(live.key))![0]!.deliveredDeviceJid).toEqual(['b:2@s.whatsapp.net'])
	})

	it('merges live state on a repeated messages.upsert and keeps chronological order', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const jid = 'a@s.whatsapp.net'
		emit(ev, 'messages.upsert', {
			messages: [message('m2', jid, 20), message('m1', jid, 10), message('m3', jid, 30)],
			type: 'append'
		})
		expect((await store.loadMessages(jid, 10)).map(m => m.key.id)).toEqual(['m1', 'm2', 'm3'])
		expect((await store.mostRecentMessage(jid))!.key.id).toBe('m3')

		const live = (await store.loadMessage(jid, 'm2'))!
		emit(ev, 'message-receipt.update', [{ key: live.key, receipt: { userJid: 'b@s.whatsapp.net', readTimestamp: 25 } }])
		emit(ev, 'messages.reaction', [
			{ key: live.key, reaction: { key: { id: 'r1', remoteJid: jid, fromMe: false }, text: '+1' } }
		])

		// The same id delivered again, with a moved timestamp, replaces the
		// content and repositions, without dropping receipts or reactions.
		const redelivered = message('m2', jid, 40)
		redelivered.message = { conversation: 'edited m2' }
		emit(ev, 'messages.upsert', { messages: [redelivered], type: 'append' })
		expect((await store.loadMessages(jid, 10)).map(m => m.key.id)).toEqual(['m1', 'm3', 'm2'])
		expect((await store.mostRecentMessage(jid))!.key.id).toBe('m2')
		const loaded = (await store.loadMessage(jid, 'm2'))!
		expect(loaded.message!.conversation).toBe('edited m2')
		expect(loaded.userReceipt).toEqual([{ userJid: 'b@s.whatsapp.net', readTimestamp: 25 }])
		expect(loaded.reactions).toHaveLength(1)
	})

	it('applies chats.update and chats.lock addressed by the alternate form to the stored chat', () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		emit(ev, 'messaging-history.set', {
			chats: [chat(pn, { conversationTimestamp: 10, unreadCount: 1 })],
			contacts: [],
			messages: [],
			isLatest: true,
			lidPnMappings: [{ pn, lid }]
		})

		emit(ev, 'chats.update', [{ id: lid, conversationTimestamp: 99, unreadCount: 2 }])
		emit(ev, 'chats.lock', { id: lid, locked: true })

		const stored = store.chats.get(pn)!
		expect(stored.id).toBe(pn)
		expect(stored.conversationTimestamp).toBe(99)
		expect(stored.unreadCount).toBe(3)
		expect((stored as Chat & { locked?: boolean }).locked).toBe(true)
		expect(store.chats.all()).toHaveLength(1)
	})

	it('merges every alias when a snapshot joins two alias components', async () => {
		const pn1 = '111@s.whatsapp.net'
		const lid1 = '222@lid'
		const pn2 = '333@s.whatsapp.net'
		const lid2 = '444@lid'
		const store = makeInMemoryStore()
		// Two components, pn1/lid1 and pn2/lid2, joined by the last entry.
		store.fromJSON({
			chats: [],
			contacts: {},
			messages: { [lid2]: [message('m1', lid2, 10)] },
			messageJidAliases: { [pn1]: lid1, [pn2]: lid2, [lid1]: pn2 },
			labels: [],
			labelAssociations: []
		})
		expect((await store.loadMessage(pn1, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessage(pn2, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessage(lid1, 'm1'))!.key.id).toBe('m1')
		expect((await store.loadMessage(lid2, 'm1'))!.key.id).toBe('m1')
	})

	it('persists the PN/LID alias map so restored messages stay reachable by either addressing', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		const pn = '111@s.whatsapp.net'
		const lid = '222@lid'
		emit(ev, 'messaging-history.set', {
			chats: [chat(lid)],
			contacts: [],
			messages: [message('m1', lid, 10)],
			isLatest: true,
			lidPnMappings: [{ pn, lid }]
		})

		const snapshot = JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<typeof store.toJSON>
		expect(Object.keys(snapshot.messages)).toEqual([lid])
		expect(snapshot.messageJidAliases).toEqual({ [pn]: lid, [lid]: lid })

		const revived = makeInMemoryStore()
		revived.fromJSON(snapshot)
		expect((await revived.loadMessage(pn, 'm1'))!.key.id).toBe('m1')
		expect((await revived.loadMessages(pn, 10)).map(m => m.key.id)).toEqual(['m1'])
		expect((await revived.loadMessage(lid, 'm1'))!.key.id).toBe('m1')

		// A snapshot from before the alias field existed still loads.
		const legacy = JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<typeof store.toJSON>
		delete legacy.messageJidAliases
		const legacyStore = makeInMemoryStore()
		legacyStore.fromJSON(legacy)
		expect((await legacyStore.loadMessage(lid, 'm1'))!.key.id).toBe('m1')
	})

	it('does not fall back to another chat by message id alone', async () => {
		const store = makeInMemoryStore()
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'messages.upsert', { messages: [message('m1', 'a@s.whatsapp.net')], type: 'append' })

		const otherKey = { id: 'm1', remoteJid: 'b@s.whatsapp.net', fromMe: false }
		emit(ev, 'messages.update', [{ key: otherKey, update: { message: { conversation: 'hacked' } } }])
		emit(ev, 'messages.reaction', [
			{ key: otherKey, reaction: { key: { id: 'r1', remoteJid: 'b@s.whatsapp.net', fromMe: false }, text: '+1' } }
		])
		emit(ev, 'messages.delete', { keys: [otherKey] })

		const loaded = await store.loadMessage('a@s.whatsapp.net', 'm1')
		expect(loaded!.message!.conversation).toBe('text m1')
		expect(loaded!.reactions ?? []).toHaveLength(0)
	})

	it('ignores a stale image fetch that settles after a removal', async () => {
		let resolveFetch: (url: string) => void = () => {}

		let calls = 0
		const profilePictureUrl = jest.fn((): Promise<string | undefined> => {
			calls++
			if (calls > 1) return Promise.resolve('https://example.invalid/new.jpg')
			return new Promise<string>(resolve => {
				resolveFetch = resolve
			})
		})
		const store = makeInMemoryStore({
			socket: { profilePictureUrl, groupMetadata: async () => undefined }
		})
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'contacts.upsert', [{ id: 'a@s.whatsapp.net' }])

		const pending = store.fetchImageUrl('a@s.whatsapp.net')
		emit(ev, 'contacts.update', [{ id: 'a@s.whatsapp.net', imgUrl: 'removed' }])
		await tick()
		resolveFetch('https://example.invalid/old.jpg')
		expect(await pending).toBeUndefined()
		expect(store.contacts['a@s.whatsapp.net']!.imgUrl).toBeUndefined()
		expect(await store.fetchImageUrl('a@s.whatsapp.net')).toBe('https://example.invalid/new.jpg')
	})

	it('ignores a changed picture fetch superseded by a removal', async () => {
		const resolvers: ((url: string) => void)[] = []
		const profilePictureUrl = jest.fn(
			() =>
				new Promise<string>(resolve => {
					resolvers.push(resolve)
				})
		)
		const store = makeInMemoryStore({
			socket: { profilePictureUrl, groupMetadata: async () => undefined }
		})
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'contacts.upsert', [{ id: 'a@s.whatsapp.net', imgUrl: 'https://example.invalid/old.jpg' }])

		emit(ev, 'contacts.update', [{ id: 'a@s.whatsapp.net', imgUrl: 'changed' }])
		emit(ev, 'contacts.update', [{ id: 'a@s.whatsapp.net', imgUrl: 'removed' }])
		resolvers[0]!('https://example.invalid/stale.jpg')
		await tick()
		expect(store.contacts['a@s.whatsapp.net']!.imgUrl).toBeUndefined()
	})

	it('applies a batch of contact updates before waiting on picture fetches', async () => {
		const resolvers = new Map<string, (url: string) => void>()
		const profilePictureUrl = jest.fn(
			(jid: string) =>
				new Promise<string>(resolve => {
					resolvers.set(jid, resolve)
				})
		)
		const store = makeInMemoryStore({
			socket: { profilePictureUrl, groupMetadata: async () => undefined }
		})
		const ev = makeEmitter()
		store.bind(ev)
		emit(ev, 'contacts.upsert', [
			{ id: 'a@s.whatsapp.net', imgUrl: 'https://example.invalid/a-old.jpg' },
			{ id: 'b@s.whatsapp.net', imgUrl: 'https://example.invalid/b-old.jpg' }
		])

		// A's fetch is still pending when B's removal, in the same batch,
		// must already be applied; a later B change then wins over it.
		emit(ev, 'contacts.update', [
			{ id: 'a@s.whatsapp.net', imgUrl: 'changed' },
			{ id: 'b@s.whatsapp.net', imgUrl: 'removed' }
		])
		expect(store.contacts['b@s.whatsapp.net']!.imgUrl).toBeUndefined()
		emit(ev, 'contacts.update', [{ id: 'b@s.whatsapp.net', imgUrl: 'changed' }])
		resolvers.get('b@s.whatsapp.net')!('https://example.invalid/b-new.jpg')
		await tick()
		resolvers.get('a@s.whatsapp.net')!('https://example.invalid/a-new.jpg')
		await tick()
		expect(store.contacts['a@s.whatsapp.net']!.imgUrl).toBe('https://example.invalid/a-new.jpg')
		expect(store.contacts['b@s.whatsapp.net']!.imgUrl).toBe('https://example.invalid/b-new.jpg')
	})

	it('ignores a stale group metadata fetch superseded by an upsert', async () => {
		let resolveFetch: (metadata: GroupMetadata) => void = () => {}

		const groupMetadata = jest.fn(
			() =>
				new Promise<GroupMetadata>(resolve => {
					resolveFetch = resolve
				})
		)
		const store = makeInMemoryStore({
			socket: { profilePictureUrl: async () => undefined, groupMetadata }
		})
		const ev = makeEmitter()
		store.bind(ev)

		const pending = store.fetchGroupMetadata('g@g.us')
		const newer = { ...group('g@g.us'), subject: 'newer' }
		emit(ev, 'groups.upsert', [newer])
		resolveFetch(group('g@g.us'))
		expect((await pending)!.subject).toBe('newer')
		expect(store.groupMetadata['g@g.us']!.subject).toBe('newer')
	})

	describe('serialization', () => {
		let dir: string

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'baileys-store-'))
		})

		afterEach(async () => {
			await rm(dir, { recursive: true, force: true })
		})

		it('round-trips through toJSON/fromJSON and a file', async () => {
			const store = makeInMemoryStore()
			const ev = makeEmitter()
			store.bind(ev)
			emit(ev, 'chats.upsert', [chat('a@s.whatsapp.net')])
			emit(ev, 'contacts.upsert', [{ id: 'a@s.whatsapp.net', name: 'A' }])
			emit(ev, 'messages.upsert', { messages: [message('m1', 'a@s.whatsapp.net')], type: 'append' })
			emit(ev, 'labels.edit', { id: '1', name: 'new', color: 0, deleted: false })
			emit(ev, 'groups.upsert', [group('g@g.us')])

			const revived = makeInMemoryStore()
			revived.fromJSON(JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<typeof store.toJSON>)
			expect(revived.chats.get('a@s.whatsapp.net')).toBeDefined()
			expect(revived.contacts['a@s.whatsapp.net']!.name).toBe('A')
			expect((await revived.loadMessage('a@s.whatsapp.net', 'm1'))!.message!.conversation).toBe('text m1')
			expect(revived.getLabels().findById('1')!.name).toBe('new')
			expect(revived.groupMetadata['g@g.us']!.subject).toBe('group')

			const path = join(dir, 'store.json')
			store.writeToFile(path)
			const fromFile = makeInMemoryStore()
			fromFile.readFromFile(path)
			expect(fromFile.chats.get('a@s.whatsapp.net')).toBeDefined()
			// a missing file is a no-op, not an error
			fromFile.readFromFile(join(dir, 'missing.json'))
		})

		it('preserves message extension fields and alternate addressing', async () => {
			const store = makeInMemoryStore()
			const ev = makeEmitter()
			store.bind(ev)
			const stored = proto.WebMessageInfo.fromObject({
				key: { id: 'm1', remoteJid: '111@s.whatsapp.net', fromMe: false },
				messageTimestamp: 100,
				message: { conversation: 'status' }
			}) as unknown as WAMessage
			stored.key.remoteJidAlt = '222@lid'
			stored.statusKind = 'group'
			stored.isGroupStatus = true
			stored.category = 'peer'
			stored.retryCount = 2
			stored.pollAddOption = {
				addOption: { optionName: 'extra' },
				metadata: { pollNameHash: new Uint8Array([1, 2, 3]) }
			}
			emit(ev, 'messages.upsert', { messages: [stored], type: 'append' })

			const revived = makeInMemoryStore()
			revived.fromJSON(JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<typeof store.toJSON>)
			const loaded = await revived.loadMessage('111@s.whatsapp.net', 'm1')
			expect(loaded!.key.remoteJidAlt).toBe('222@lid')
			expect(loaded!.statusKind).toBe('group')
			expect(loaded!.isGroupStatus).toBe(true)
			expect(loaded!.category).toBe('peer')
			expect(loaded!.retryCount).toBe(2)
			expect(loaded!.pollAddOption!.addOption!.optionName).toBe('extra')
			expect(Array.from(loaded!.pollAddOption!.metadata!.pollNameHash!)).toEqual([1, 2, 3])
		})

		it('preserves byte fields of plain and instance messages through serialization', async () => {
			const store = makeInMemoryStore()
			const ev = makeEmitter()
			store.bind(ev)
			const jid = 'a@s.whatsapp.net'
			const plain = message('m1', jid, 10)
			plain.messageSecret = Buffer.from([1, 2, 3])
			plain.message = {
				extendedTextMessage: { text: 'hi', contextInfo: { conversionData: new Uint8Array([4, 5]) } }
			}
			const instance = proto.WebMessageInfo.fromObject({
				key: { id: 'm2', remoteJid: jid, fromMe: false },
				messageTimestamp: 20,
				message: { conversation: 'instance' },
				messageSecret: new Uint8Array([6, 7, 8])
			}) as unknown as WAMessage
			emit(ev, 'messages.upsert', { messages: [plain, instance], type: 'append' })

			const snapshot = JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<typeof store.toJSON>
			// Bytes are base64 in the snapshot, never an index-keyed object.
			expect(snapshot.messages[jid]![0]!.messageSecret).toBe(Buffer.from([1, 2, 3]).toString('base64'))
			expect(snapshot.messages[jid]![1]!.messageSecret).toBe(Buffer.from([6, 7, 8]).toString('base64'))

			const revived = makeInMemoryStore()
			revived.fromJSON(snapshot)
			const loadedPlain = (await revived.loadMessage(jid, 'm1'))!
			expect(Array.from(loadedPlain.messageSecret!)).toEqual([1, 2, 3])
			expect(Array.from(loadedPlain.message!.extendedTextMessage!.contextInfo!.conversionData!)).toEqual([4, 5])
			const loadedInstance = (await revived.loadMessage(jid, 'm2'))!
			expect(Array.from(loadedInstance.messageSecret!)).toEqual([6, 7, 8])
		})
	})
})
