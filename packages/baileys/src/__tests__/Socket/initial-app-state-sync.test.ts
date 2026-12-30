import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { proto } from 'protococktail'
import type { Chat, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { getFirstSync } from '../../Utils/first-sync-settings'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

const logger = P({ level: 'silent' })
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()

let ev: ReturnType<typeof makeEventBuffer>
let ws: EventEmitter & { isOpen: boolean }
let creds: ReturnType<typeof initAuthCreds>
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
let endConnection: () => void
const store: { [type: string]: { [id: string]: unknown } } = {}
const syncKey = { keyData: Buffer.alloc(32, 7) }
const SYNC_KEY_ID = Buffer.from('sync-key').toString('base64')
const PEER = '5511888888888@s.whatsapp.net'
const PEER_LID = '200000000000001@lid'

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev,
		ws,
		authState: {
			creds,
			keys: {
				get: async (type: string) => ({ ...store[type] }),
				set: async (data: typeof store) => {
					for (const type in data) store[type] = { ...store[type], ...data[type] }
				},
				transaction: async <T>(work: () => Promise<T>) => work()
			}
		},
		generateMessageTag: () => 'tag-1',
		sendNode,
		query,
		signalRepository: {
			lidMapping: {
				getLIDForPN: async () => null,
				getPNForLID: async () => null,
				storeLIDPNMappings: async () => {}
			}
		},
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: async () => {},
		registerSocketEndHandler,
		registerConnectionEndHandler: (handler: () => void) => {
			endConnection = handler
		},
		getMediaHost: () => undefined
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const emptyCollectionReply = (node: BinaryNode): BinaryNode => {
	const sync = getBinaryNodeChild(node, 'sync')
	const col = getBinaryNodeChild(sync, 'collection')
	return {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [
			{
				tag: 'sync',
				attrs: {},
				content: [{ tag: 'collection', attrs: { name: col?.attrs.name || 'regular', has_more_patches: 'false' } }]
			}
		]
	}
}

const skippedFullHistory: WAMessage = {
	key: { id: 'hist-full-1', fromMe: true, remoteJid: '5511999999999@s.whatsapp.net' },
	messageTimestamp: 1700000000,
	message: {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
			historySyncNotification: {
				syncType: proto.Message.HistorySyncType.FULL
			}
		}
	}
}

describe('initial app-state sync when history sync is disabled or skipped (#1957, #1816)', () => {
	afterEach(() => {
		ev?.destroy()
		for (const type in store) delete store[type]
		jest.useRealTimers()
		jest.clearAllMocks()
	})

	const setup = (overrides: { accountSyncCounter?: number; shouldSyncHistoryMessage?: () => boolean } = {}) => {
		ev = makeEventBuffer(logger)
		ws = Object.assign(new EventEmitter(), { isOpen: true })
		creds = {
			...initAuthCreds(),
			me: { id: '5511999999999:1@s.whatsapp.net', name: 'Me' },
			accountSyncCounter: overrides.accountSyncCounter ?? 0
		}
		ev.on('creds.update', update => Object.assign(creds, update))
		query.mockImplementation(async node => emptyCollectionReply(node))
		return setupSocket(overrides)
	}

	const setupSocket = (overrides: { shouldSyncHistoryMessage?: () => boolean }) => {
		const sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			fireInitQueries: false,
			markOnlineOnConnect: false,
			shouldSyncHistoryMessage: overrides.shouldSyncHistoryMessage ?? DEFAULT_CONNECTION_CONFIG.shouldSyncHistoryMessage
		})
		return { sock }
	}

	const appStateQueriedCollections = () =>
		query.mock.calls
			.filter(([node]) => node.attrs.xmlns === 'w:sync:app:state')
			.map(([node]) => getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')?.attrs.name)

	it('runs initial app-state sync on fresh pairing even when shouldSyncHistoryMessage returns false', async () => {
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateQueriedCollections()).toContain('critical_unblock_low')
		expect(ev.isBuffering()).toBe(false)
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('runs initial app-state sync when the first history sync notification is skipped (e.g. FULL)', async () => {
		const { sock } = setup({ accountSyncCounter: 0 })

		ev.emit('connection.update', { receivedPendingNotifications: true })
		expect(ev.isBuffering()).toBe(true)

		await sock.upsertMessage(skippedFullHistory, 'append')
		await new Promise(resolve => setTimeout(resolve, 150))

		expect(appStateQueriedCollections()).toContain('critical_unblock_low')
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('gives the app a skipped history notification once, also when a listener fails on another event', async () => {
		const { sock } = setup({ accountSyncCounter: 0 })
		const seen: unknown[] = []
		ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id)))
		const failing = jest.fn(() => {
			throw new Error('listener failed')
		})
		ev.on('contacts.update', failing)
		ev.emit('connection.update', { receivedPendingNotifications: true })
		ev.emit('contacts.update', [{ id: PEER, name: 'Peer' }])
		await sock.upsertInboundMessage(skippedFullHistory, 'append')
		expect(failing).toHaveBeenCalledTimes(1)
		// the server can send it again
		await sock.upsertInboundMessage(skippedFullHistory, 'append')
		await new Promise(resolve => setTimeout(resolve, 150))
		expect(seen).toEqual(['hist-full-1'])
		expect(creds.accountSyncCounter).toBe(1)
	})

	describe('a message that goes out at once and that a listener fails on', () => {
		const message = (): WAMessage => ({ key: { id: 'M1', remoteJid: PEER }, message: { conversation: 'text' } })
		const deliver = async (sock: ReturnType<typeof setup>['sock']) => {
			const delivery = sock.upsertInboundMessage(message(), 'notify')
			// as when the stanza before it is done meanwhile
			ev.flush()
			await delivery
		}

		const failOnce = () =>
			jest.fn<() => void>().mockImplementationOnce(() => {
				throw new Error('listener failed')
			})

		it.each(['ev.on', 'ev.process'])('comes again for all when one of two fails, the other with %s', async how => {
			const { sock } = setup({ accountSyncCounter: 1 })
			const failing = failOnce()
			const other = jest.fn()
			ev.on('messages.upsert', failing)
			if (how === 'ev.on') ev.on('messages.upsert', other)
			else ev.process(events => void (events['messages.upsert'] && other()))
			await expect(deliver(sock)).rejects.toThrow('listener failed')
			expect(other).toHaveBeenCalledTimes(1)
			await deliver(sock)
			expect(failing).toHaveBeenCalledTimes(2)
			expect(other).toHaveBeenCalledTimes(2)
		})

		it('comes again when nobody got it', async () => {
			const { sock } = setup({ accountSyncCounter: 1 })
			const failing = [failOnce(), failOnce()]
			for (const listener of failing) ev.on('messages.upsert', listener)
			await expect(deliver(sock)).rejects.toThrow('listener failed')
			await deliver(sock)
			for (const listener of failing) expect(listener).toHaveBeenCalledTimes(2)
		})

		it('still gives its error to an app that emits it', () => {
			setup({ accountSyncCounter: 1 })
			ev.on('messages.upsert', failOnce())
			ev.on('messages.upsert', () => {})
			expect(() => ev.emit('messages.upsert', { messages: [message()], type: 'notify' })).toThrow('listener failed')
		})
	})

	it('syncs again on the next connection when a collection failed', async () => {
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })
		query.mockImplementation(async node => {
			const name = getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')?.attrs.name
			if (name === 'regular_low') throw new Error('sync failed')
			return emptyCollectionReply(node)
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateQueriedCollections()).toEqual(expect.arrayContaining(['regular_low', 'regular']))
		expect(creds.accountSyncCounter).toBe(0)

		// the next connection starts over and finishes
		endConnection()
		query.mockClear()
		query.mockImplementation(async node => emptyCollectionReply(node))
		setupSocket({ shouldSyncHistoryMessage: () => false })
		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateQueriedCollections()).toContain('regular_low')
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('raises the counter after a history timeout only once the sync is complete', async () => {
		jest.useFakeTimers()
		setup({ accountSyncCounter: 0 })
		query.mockImplementation(async () => {
			throw new Error('sync failed')
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await jest.advanceTimersByTimeAsync(20_100)

		expect(appStateQueriedCollections()).toContain('regular')
		expect(creds.accountSyncCounter).toBe(0)
	})

	it("ignores someone else's history notification while waiting for ours", async () => {
		const { sock } = setup({ accountSyncCounter: 0 })

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await sock.upsertMessage(
			{ ...skippedFullHistory, key: { id: 'spoofed', fromMe: false, remoteJid: PEER } },
			'notify'
		)
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateQueriedCollections()).toEqual([])
		expect(ev.isBuffering()).toBe(true)
	})

	it.each(['ON_DEMAND', 'RECENT_CONVERSATIONS_ON_DEMAND'] as const)(
		'keeps waiting for the first sync after a %s answer',
		async type => {
			const { sock } = setup({ accountSyncCounter: 0 })
			const syncType = proto.Message.HistorySyncType[type]
			const payload = proto.HistorySync.encode({ syncType: proto.HistorySync.HistorySyncType[type] }).finish()

			ev.emit('connection.update', { receivedPendingNotifications: true })
			await sock.upsertMessage(
				{
					...skippedFullHistory,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
							historySyncNotification: { syncType, initialHistBootstrapInlinePayload: deflateSync(payload) }
						}
					}
				},
				'append'
			)
			await new Promise(resolve => setTimeout(resolve, 60))

			expect(appStateQueriedCollections()).toEqual([])
			expect(ev.isBuffering()).toBe(true)
		}
	)

	it('reports chats deleted or cleared after the first sync, not the ones before it', async () => {
		store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
		const { sock } = setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })
		const events: string[] = []
		ev.on('chats.delete', () => events.push('chats.delete'))
		ev.on('chats.clear', () => events.push('chats.clear'))
		ev.on('contacts.upsert', () => events.push('contacts.upsert'))
		ev.on('creds.update', update => {
			if (update.accountSyncCounter) events.push('counter')
		})

		let state = newLTHashState()
		const encode = async (index: string[], syncAction: proto.ISyncActionValue) => {
			const next = await encodeSyncdPatch(
				{ type: 'regular_high', apiVersion: 6, operation: proto.SyncdMutation.SyncdOperation.SET, index, syncAction },
				SYNC_KEY_ID,
				state,
				async () => syncKey
			)
			state = next.state
			const patch = proto.SyncdPatch.encode({ ...next.patch, version: { version: state.version } }).finish()
			return { tag: 'patch', attrs: {}, content: patch }
		}

		const clear = { clearChatAction: { messageRange: { lastMessageTimestamp: 1700000000 } } }
		let patches: BinaryNode[] = [
			await encode(['deleteChat', PEER, '1'], { deleteChatAction: {} }),
			await encode(['clearChat', PEER, '1', '0'], clear),
			await encode(['contact', PEER], { contactAction: { fullName: 'Peer' } })
		]
		query.mockImplementation(async node => {
			const reply = emptyCollectionReply(node)
			const collection = getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!
			if (collection.attrs.name === 'regular_high') collection.content = patches.splice(0)
			return reply
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 200))
		expect(events).toEqual(['contacts.upsert', 'counter'])

		patches = [
			await encode(['deleteChat', PEER, '1'], { deleteChatAction: {} }),
			await encode(['clearChat', PEER, '1', '0'], clear)
		]
		await sock.resyncAppState(['regular_high'], false)
		await new Promise(resolve => setTimeout(resolve, 150))
		expect(events).toEqual(['contacts.upsert', 'counter', 'chats.delete', 'chats.clear'])
	})

	it.each<[string, string, proto.ISyncActionValue]>([
		['a contact', PEER, { contactAction: { fullName: 'Peer', lidJid: PEER_LID, username: 'peer.name' } }],
		['a LID contact', PEER_LID, { lidContactAction: { fullName: 'Peer', username: 'peer.name' } }]
	])('knows the username of %s while the sync is still buffered', async (_, id, syncAction) => {
		store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
		const { sock } = setup({ accountSyncCounter: 1 })
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular_high',
				apiVersion: 6,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['contact', id],
				syncAction
			},
			SYNC_KEY_ID,
			newLTHashState(),
			async () => syncKey
		)
		const content = proto.SyncdPatch.encode({ ...patch, version: { version: state.version } }).finish()
		const patches: BinaryNode[] = [{ tag: 'patch', attrs: {}, content }]
		query.mockImplementation(async node => {
			const reply = emptyCollectionReply(node)
			getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!.content = patches.splice(0)
			return reply
		})
		const upserts = jest.fn()
		ev.on('contacts.upsert', upserts)

		ev.buffer()
		await sock.resyncAppState(['regular_high'], false)
		expect(upserts).not.toHaveBeenCalled()
		expect(sock.getKnownUsername(PEER_LID)).toBe('peer.name')

		ev.flush()
		expect(upserts).toHaveBeenCalledTimes(1)
	})

	it.each<[string, string, proto.ISyncActionValue, boolean]>([
		[
			'a PN contact, buffered',
			PEER,
			{ contactAction: { fullName: 'Peer', lidJid: PEER_LID, username: 'new.name' } },
			true
		],
		[
			'a PN contact, unbuffered',
			PEER,
			{ contactAction: { fullName: 'Peer', lidJid: PEER_LID, username: 'new.name' } },
			false
		],
		['a LID contact, buffered', PEER_LID, { lidContactAction: { fullName: 'Peer', username: 'new.name' } }, true],
		['a LID contact, unbuffered', PEER_LID, { lidContactAction: { fullName: 'Peer', username: 'new.name' } }, false]
	])(
		'lets app-state sync update the cache with a newer username without corrective updates (%s)',
		async (_, id, syncAction, buffered) => {
			store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
			const { sock } = setup({ accountSyncCounter: 1 })
			sock.learnUsernames([{ id: PEER_LID, username: 'old.name' }])

			const { patch, state } = await encodeSyncdPatch(
				{
					type: 'regular_high',
					apiVersion: 6,
					operation: proto.SyncdMutation.SyncdOperation.SET,
					index: ['contact', id],
					syncAction
				},
				SYNC_KEY_ID,
				newLTHashState(),
				async () => syncKey
			)
			const content = proto.SyncdPatch.encode({ ...patch, version: { version: state.version } }).finish()
			const patches: BinaryNode[] = [{ tag: 'patch', attrs: {}, content }]
			query.mockImplementation(async node => {
				const reply = emptyCollectionReply(node)
				getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!.content = patches.splice(0)
				return reply
			})
			const upserts: unknown[] = []
			const updates: unknown[] = []
			ev.on('contacts.upsert', c => upserts.push(...c))
			ev.on('contacts.update', u => updates.push(...u))

			if (buffered) ev.buffer()
			await sock.resyncAppState(['regular_high'], false)
			if (buffered) {
				expect(upserts).toEqual([])
				ev.flush()
			} else {
				await new Promise(resolve => setTimeout(resolve, 150))
			}

			expect(upserts).toEqual([expect.objectContaining({ id, username: 'new.name' })])
			expect(updates).toEqual([])
			expect(sock.getKnownUsername(PEER_LID)).toBe('new.name')
		}
	)

	it.each<[string, string, proto.ISyncActionValue]>([
		['a contact', PEER, { contactAction: { fullName: 'Peer', lidJid: PEER_LID } }],
		['a LID contact', PEER_LID, { lidContactAction: { fullName: 'Peer' } }]
	])('reports a username again after %s was synced without it', async (_, id, syncAction) => {
		store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
		const { sock } = setup({ accountSyncCounter: 1 })
		sock.learnUsernames([{ id: PEER_LID, username: 'peer.name' }])
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular_high',
				apiVersion: 6,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['contact', id],
				syncAction
			},
			SYNC_KEY_ID,
			newLTHashState(),
			async () => syncKey
		)
		const content = proto.SyncdPatch.encode({ ...patch, version: { version: state.version } }).finish()
		const patches: BinaryNode[] = [{ tag: 'patch', attrs: {}, content }]
		query.mockImplementation(async node => {
			const reply = emptyCollectionReply(node)
			getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!.content = patches.splice(0)
			return reply
		})
		const updates: unknown[] = []
		ev.on('contacts.update', u => updates.push(...u))

		await sock.resyncAppState(['regular_high'], false)
		sock.learnUsernames([{ id: PEER_LID, username: 'peer.name' }])
		expect(updates).toEqual([{ id: PEER_LID, username: 'peer.name' }])
	})

	it('does not seed a username from a REMOVE contact mutation', async () => {
		store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
		const { sock } = setup({ accountSyncCounter: 1 })
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular_high',
				apiVersion: 6,
				operation: proto.SyncdMutation.SyncdOperation.REMOVE,
				index: ['contact', PEER_LID],
				syncAction: { lidContactAction: { fullName: 'Peer', username: 'removed.name' } }
			},
			SYNC_KEY_ID,
			newLTHashState(),
			async () => syncKey
		)
		const content = proto.SyncdPatch.encode({ ...patch, version: { version: state.version } }).finish()
		const patches: BinaryNode[] = [{ tag: 'patch', attrs: {}, content }]
		query.mockImplementation(async node => {
			const reply = emptyCollectionReply(node)
			getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!.content = patches.splice(0)
			return reply
		})

		await sock.resyncAppState(['regular_high'], false)
		expect(sock.getKnownUsername(PEER_LID)).toBeUndefined()
	})

	describe('with history', () => {
		const encode = async (index: string[], syncAction: proto.ISyncActionValue, from = newLTHashState()) => {
			const { patch, state } = await encodeSyncdPatch(
				{
					type: 'regular_low',
					apiVersion: 5,
					operation: proto.SyncdMutation.SyncdOperation.SET,
					index,
					syncAction
				},
				SYNC_KEY_ID,
				from,
				async () => syncKey
			)
			const content = proto.SyncdPatch.encode({ ...patch, version: { version: state.version } }).finish()
			return [{ tag: 'patch', attrs: {}, content }]
		}

		const encodePin = (pinned: boolean, timestamp: number, from?: ReturnType<typeof newLTHashState>) =>
			encode(['pin_v1', PEER], { pinAction: { pinned }, timestamp }, from)

		/** Logs in with one chat in the history and answers `regular_low` with these patches, `chat` is what the app has. */
		const login = async (answer: (node: BinaryNode) => Promise<BinaryNode[]> | undefined) => {
			store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
			const { sock } = setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => true })
			creds.myAppStateKeyId = SYNC_KEY_ID
			const chat: Partial<Chat> = {}
			ev.on('messaging-history.set', ({ chats }) => Object.assign(chat, ...chats))
			ev.on('chats.update', updates => Object.assign(chat, ...updates))
			let isSent = false
			query.mockImplementation(async node => {
				const reply = emptyCollectionReply(node)
				const collection = getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')!
				// time for the history to be read, then another stanza as in `processNodeWithBuffer`
				await new Promise(resolve => setTimeout(resolve, 30))
				ev.buffer()
				ev.flush()
				isSent ||= chat.id === PEER
				collection.content = await answer(node)
				return reply
			})

			const payload = proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [{ id: PEER, conversationTimestamp: 1700000000 }]
			}).finish()
			ev.emit('connection.update', { receivedPendingNotifications: true })
			const synced = sock.upsertMessage(
				{
					...skippedFullHistory,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
							historySyncNotification: {
								syncType: proto.Message.HistorySyncType.INITIAL_BOOTSTRAP,
								initialHistBootstrapInlinePayload: deflateSync(payload)
							}
						}
					}
				},
				'append'
			)
			const finish = async () => {
				await synced
				await new Promise(resolve => setTimeout(resolve, 150))
				expect(isSent).toBe(true)
				expect(creds.accountSyncCounter).toBe(1)
			}

			return { sock, chat, finish }
		}

		const collectionOf = (node: BinaryNode) => getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')!

		it('delivers the settings of a chat that another stanza sent during the sync', async () => {
			const patches = await encodePin(true, 1700000000)
			const { chat, finish } = await login(async node =>
				collectionOf(node).attrs.name === 'regular_low' ? patches : []
			)
			await finish()
			expect(chat).toMatchObject({ id: PEER, pinned: 1700000000 })

			// the chats are only remembered until the sync is done
			getFirstSync(ev)!.sink.emit('chats.update', [{ id: PEER, muteEndTime: 7, conditional: () => undefined }])
			expect(chat.muteEndTime).toBeUndefined()
		})

		it('does not archive a chat again that a live message took out of the archive', async () => {
			const range = { lastMessageTimestamp: 1700000000 }
			const patches = await encode(['archive', PEER], { archiveChatAction: { archived: true, messageRange: range } })
			const { sock, chat, finish } = await login(async node =>
				collectionOf(node).attrs.name === 'regular_low' ? patches : []
			)
			creds.accountSettings.unarchiveChats = true
			await sock.upsertMessage(
				{
					key: { id: 'live-1', fromMe: false, remoteJid: PEER },
					messageTimestamp: 1700000009,
					message: { conversation: 'hi' }
				},
				'notify'
			)
			await finish()
			expect(chat).toMatchObject({ id: PEER, archived: false, unreadCount: 1 })
		})

		it('keeps nothing on a connection after the first sync, or once the socket has ended', async () => {
			setup({ accountSyncCounter: 1 })
			expect(getFirstSync(ev)).toBeUndefined()
			setup({ accountSyncCounter: 0 })
			const stops = registerSocketEndHandler.mock.calls.map(([handler]) => handler)
			expect(stops).toContain(getFirstSync(ev)!.stop)
		})

		it('keeps the order of a pin by the app and one by the phone after it', async () => {
			const answers: string[] = []
			const { sock, chat, finish } = await login(async node => {
				const collection = collectionOf(node)
				if (collection.attrs.name !== 'regular_low') return []
				if (getBinaryNodeChild(collection, 'patch')) {
					answers.push('app')
					return []
				}

				const saved = store['app-state-sync-version']?.regular_low as ReturnType<typeof newLTHashState> | undefined
				// before the pin of the app there is nothing, after it the phone has unpinned the chat
				answers.push(saved?.version ? 'phone' : 'nothing')
				return saved?.version ? encodePin(false, 1700000005, saved) : []
			})
			await sock.chatModify({ pin: true }, PEER)
			await finish()
			expect(answers).toEqual(['nothing', 'app', 'phone'])
			expect(chat).toMatchObject({ id: PEER, pinned: null })
		})
	})

	it('stars every message of the list', async () => {
		store['app-state-sync-key'] = { [SYNC_KEY_ID]: syncKey }
		const { sock } = setup({ accountSyncCounter: 1 })
		creds.myAppStateKeyId = SYNC_KEY_ID

		const starred: WAMessage['key'][] = []
		ev.on('messages.update', updates => starred.push(...updates.map(({ key }) => key)))
		await sock.star(PEER, [{ id: 'A' }, { id: 'B', fromMe: true }], true)

		const patches = query.mock.calls.filter(([node]) => {
			const collection = getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')
			return collection?.attrs.name === 'regular_high' && getBinaryNodeChild(collection, 'patch')
		})
		expect(patches).toHaveLength(2)
		await new Promise(resolve => setTimeout(resolve, 150))
		expect(starred).toMatchObject([
			{ id: 'A', fromMe: false },
			{ id: 'B', fromMe: true }
		])
	})

	it('keeps messages flowing while the background sync runs', async () => {
		const { sock } = setup({ accountSyncCounter: 0 })
		let release = () => {}

		const gate = new Promise<void>(resolve => (release = resolve))
		query.mockImplementation(async node => {
			await gate
			return emptyCollectionReply(node)
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		// resolves although no collection has answered yet
		await sock.upsertMessage(skippedFullHistory, 'append')
		await new Promise(resolve => setTimeout(resolve, 150))

		expect(appStateQueriedCollections()).toHaveLength(1)
		expect(ev.isBuffering()).toBe(false)
		expect(creds.accountSyncCounter).toBe(0)

		release()
		await new Promise(resolve => setTimeout(resolve, 60))
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('does not run full initial app-state sync on reconnect when accountSyncCounter > 0', async () => {
		setup({ accountSyncCounter: 1, shouldSyncHistoryMessage: () => false })

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateQueriedCollections()).toEqual([])
		expect(ev.isBuffering()).toBe(false)
	})
})
