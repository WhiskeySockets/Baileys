import { Boom } from '@hapi/boom'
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
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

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
	const cols = getBinaryNodeChildren(sync, 'collection')
	return {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [
			{
				tag: 'sync',
				attrs: {},
				content: (cols.length ? cols : [{ tag: 'collection', attrs: { name: 'regular' } }]).map(col => ({
					tag: 'collection',
					attrs: { name: col.attrs.name || 'regular', has_more_patches: 'false' }
				}))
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

	const appStateSyncQueries = () => query.mock.calls.filter(([node]) => node.attrs.xmlns === 'w:sync:app:state')

	const appStateQueriedCollections = () =>
		appStateSyncQueries().flatMap(([node]) =>
			getBinaryNodeChildren(getBinaryNodeChild(node, 'sync'), 'collection').map(col => col.attrs.name)
		)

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
			const cols = getBinaryNodeChildren(getBinaryNodeChild(node, 'sync'), 'collection')
			if (cols.length === 1 && cols[0]?.attrs.name === 'regular_low') throw new Error('sync failed')
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'sync',
						attrs: {},
						content: cols.map(col => ({
							tag: 'collection',
							attrs: {
								name: col.attrs.name || 'regular',
								...(col.attrs.name === 'regular_low' ? { type: 'error' } : { has_more_patches: 'false' })
							}
						}))
					}
				]
			}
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
			for (const collection of getBinaryNodeChildren(getBinaryNodeChild(reply, 'sync'), 'collection')) {
				if (collection.attrs.name === 'regular_high') collection.content = patches.splice(0)
			}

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
				const reqCols = getBinaryNodeChildren(getBinaryNodeChild(node, 'sync'), 'collection')
				const replyCols = getBinaryNodeChildren(getBinaryNodeChild(reply, 'sync'), 'collection')
				// time for the history to be read, then another stanza as in `processNodeWithBuffer`
				await new Promise(resolve => setTimeout(resolve, 30))
				ev.buffer()
				ev.flush()
				isSent ||= chat.id === PEER
				for (let i = 0; i < replyCols.length; i++) {
					const singleNode: BinaryNode = {
						...node,
						content: [{ tag: 'sync', attrs: {}, content: [reqCols[i]!] }]
					}
					replyCols[i]!.content = await answer(singleNode)
				}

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

		expect(appStateSyncQueries()).toHaveLength(1)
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

	it('batches all five initial app-state collections into one sync IQ', async () => {
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateSyncQueries()).toHaveLength(1)
		expect(appStateQueriedCollections()).toHaveLength(5)
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('aborts cleanly if the connection closes mid-batch-sync and finishes on reconnect', async () => {
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })
		let release = () => {}

		const gate = new Promise<void>(resolve => (release = resolve))

		query.mockImplementation(async node => {
			await gate
			return emptyCollectionReply(node)
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(appStateSyncQueries()).toHaveLength(1)

		// Connection drops while the batched sync IQ is in flight
		ws.isOpen = false
		endConnection()
		release()
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(creds.accountSyncCounter).toBe(0)

		// Reconnect on a fresh socket completes the batched sync cleanly
		ev.destroy()
		query.mockClear()
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })
		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		expect(appStateSyncQueries()).toHaveLength(1)
		expect(appStateQueriedCollections()).toHaveLength(5)
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('retries only the failed collection when a batched reply returns a partial error', async () => {
		setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => false })
		let regularFailedOnce = false
		query.mockImplementation(async node => {
			const cols = getBinaryNodeChildren(getBinaryNodeChild(node, 'sync'), 'collection')
			if (cols.length > 1 && !regularFailedOnce) {
				regularFailedOnce = true
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [
						{
							tag: 'sync',
							attrs: {},
							content: cols.map(col => ({
								tag: 'collection',
								attrs: {
									name: col.attrs.name || 'regular',
									...(col.attrs.name === 'regular' ? { type: 'error' } : { has_more_patches: 'false' })
								}
							}))
						}
					]
				}
			}

			return emptyCollectionReply(node)
		})

		ev.emit('connection.update', { receivedPendingNotifications: true })
		await new Promise(resolve => setTimeout(resolve, 60))

		// 1 batched IQ for all 5 + 1 single-collection retry for 'regular' only
		expect(appStateSyncQueries()).toHaveLength(2)
		expect(creds.accountSyncCounter).toBe(1)
	})

	it('releases a concurrent exclusive drain', async () => {
		const { sock } = setup({ accountSyncCounter: 1 })
		const sync = sock.resyncAppState(['regular_high', 'regular_low'], false)
		const drain = sock.appStatePatchMutex.exclusive(async () => {})
		let finished = false
		void Promise.all([sync, drain]).then(() => {
			finished = true
		})
		await new Promise(resolve => setImmediate(resolve))
		expect(finished).toBe(true)
	})

	it('keeps a good collection when a sibling cannot be decoded', async () => {
		const { sock } = setup({ accountSyncCounter: 1 })
		query.mockImplementation(async node => {
			const reply = emptyCollectionReply(node)
			const cols = getBinaryNodeChildren(getBinaryNodeChild(reply, 'sync'), 'collection')
			for (const col of cols) {
				if (col.attrs.name === 'regular_low') col.content = [{ tag: 'patch', attrs: {}, content: Buffer.from([0x80]) }]
			}

			return reply
		})
		await sock.resyncAppState(['regular_high', 'regular_low'], false)
		expect(appStateQueriedCollections().filter(name => name === 'regular_high')).toHaveLength(1)
	})

	it('never sends stale requests after disconnect during a state read', async () => {
		const { sock } = setup({ accountSyncCounter: 1 })
		store['app-state-sync-version'] = Object.defineProperty({}, 'regular_high', {
			enumerable: true,
			get: () => {
				endConnection()
				return undefined
			}
		})
		await sock.resyncAppState(['regular_high', 'regular_low'], false)
		expect(appStateSyncQueries()).toHaveLength(0)
	})

	it('still syncs readable collections and rejects a failed version read', async () => {
		const { sock } = setup({ accountSyncCounter: 1 })
		const read = sock.authState.keys.get
		const failure = new Error('store unavailable')
		sock.authState.keys.get = (type, ids) => {
			if (type === 'app-state-sync-version' && ids.includes('regular_low')) throw failure
			return read(type, ids)
		}

		await expect(sock.resyncAppState(['regular_high', 'regular_low'], false)).rejects.toBe(failure)
		expect(appStateQueriedCollections()).toEqual(['regular_high'])
	})

	it.each([400, 404, 405, 406, 419, 429])('does not fan out a global refusal (%i)', async code => {
		const { sock } = setup({ accountSyncCounter: 1 })
		query.mockImplementation(async () => {
			throw new Boom('refused', { data: code })
		})
		await sock.resyncAppState(['regular_high', 'regular_low'], false)
		expect(appStateSyncQueries()).toHaveLength(1)
	})

	it('leaves an incomplete bootstrap for the next login and releases history', async () => {
		const { sock } = setup({ accountSyncCounter: 0, shouldSyncHistoryMessage: () => true })
		query.mockImplementation(async () => {
			throw new Boom('refused', { data: 419 })
		})
		const payload = proto.HistorySync.encode({
			syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
			conversations: [{ id: PEER, conversationTimestamp: 1700000000 }]
		}).finish()
		ev.emit('connection.update', { receivedPendingNotifications: true })
		await sock.upsertMessage(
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
		expect(creds.accountSyncCounter).toBe(0)
		expect(ev.isBuffering()).toBe(false)
	})
})
