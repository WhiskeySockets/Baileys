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
			set.add(listener as (arg: never) => void)
			listeners.set(event, set)
		},
		off: (event, listener) => {
			listeners.get(event)?.delete(listener as (arg: never) => void)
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
	} as BaileysEventEmitter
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
		expect(
			waLabelAssociationKey.key({ type: LabelAssociationType.Chat, chatId: 'c', labelId: '1' })
		).toBe('c1')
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

	it('applies history sync, clears on the latest chunk and skips on-demand', () => {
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

		emit(ev, 'messaging-history.set', {
			chats: [chat('b@s.whatsapp.net')],
			contacts: [],
			messages: [],
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND
		})
		expect(store.chats.get('b@s.whatsapp.net')).toBeUndefined()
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
		const profilePictureUrl = jest.fn(async (_jid: string) => 'https://example.invalid/pic.jpg')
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
		const profilePictureUrl = jest.fn(async (_jid: string) => 'https://example.invalid/pic.jpg')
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
	})
})
