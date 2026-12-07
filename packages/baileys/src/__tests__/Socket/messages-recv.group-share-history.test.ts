import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const ev = Object.assign(new EventEmitter(), {
	createBufferedFunction: <T>(fn: T) => fn,
	buffer: () => {},
	flush: () => {}
})

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: '11111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		signalRepository: { lidMapping: { getLIDForPN: async () => null } },
		serverProps: {},
		ev,
		ws: new EventEmitter(),
		registerSocketEndHandler: () => {},
		registerConnectionEndHandler: () => {},
		sendNode,
		notificationMutex: { mutex: <T>(fn: () => Promise<T>) => fn() },
		onUnexpectedError: (err: Error) => console.error('UNEXPECTED', err)
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const mexNotification = (opName: string, data: unknown): BinaryNode => ({
	tag: 'notification',
	attrs: { from: 's.whatsapp.net', type: 'mex', id: 'n1', t: '1700000000' },
	content: [{ tag: 'update', attrs: { op_name: opName }, content: Buffer.from(JSON.stringify({ data })) }]
})

describe('member share group history mode MEX notification', () => {
	it('emits groups.update with the new mode and author', async () => {
		sendNode.mockResolvedValue(undefined)
		const sock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
		const updates = new Promise(resolve => ev.once('groups.update', resolve))

		sock.ws.emit(
			'CB:notification',
			mexNotification('NotificationGroupMemberShareGroupHistoryModePropertyUpdate', {
				xwa2_notify_group_on_prop_change: {
					id: '120363000000000000@g.us',
					update_time: '1700000000000',
					properties: { member_share_group_history_mode: 'ALL_MEMBER_SHARE' },
					updated_by: { id: '99999@lid', pn: '5511999999999@s.whatsapp.net', notify_name: 'A' }
				}
			})
		)

		expect(await updates).toEqual([
			{
				id: '120363000000000000@g.us',
				memberShareGroupHistoryMode: 'all_member_share',
				author: '99999@lid',
				authorPn: '5511999999999@s.whatsapp.net'
			}
		])
	})
})
