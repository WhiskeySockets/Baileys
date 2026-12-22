import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

const logger = P({ level: 'silent' })
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()

let ev: ReturnType<typeof makeEventBuffer>
let ws: EventEmitter & { isOpen: boolean }
let creds: ReturnType<typeof initAuthCreds>

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev,
		ws,
		authState: {
			creds,
			keys: {
				get: async () => ({}),
				set: async () => {},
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
		registerSocketEndHandler: jest.fn(),
		registerConnectionEndHandler: jest.fn(),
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
