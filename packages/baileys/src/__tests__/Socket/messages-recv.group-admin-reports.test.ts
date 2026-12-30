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
		learnLIDMappings: async () => {},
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

const groupNotification = (tag: string): BinaryNode => ({
	tag: 'notification',
	attrs: {
		from: '120363000000000000@g.us',
		type: 'w:gp2',
		id: 'n1',
		t: '1700000000',
		participant: '99999@lid',
		participant_pn: '5511999999999@s.whatsapp.net',
		participant_username: 'adminuser'
	},
	content: [{ tag, attrs: {} }]
})

describe('admin reports group notification', () => {
	it.each([
		['allow_admin_reports', true],
		['not_allow_admin_reports', false]
	])('emits groups.update for %s', async (tag, allowAdminReports) => {
		sendNode.mockResolvedValue(undefined)
		const sock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
		const updates = new Promise(resolve => ev.once('groups.update', resolve))

		sock.ws.emit('CB:notification', groupNotification(tag))

		expect(await updates).toEqual([
			{
				id: '120363000000000000@g.us',
				allowAdminReports,
				author: '99999@lid',
				authorPn: '5511999999999@s.whatsapp.net',
				authorUsername: 'adminuser'
			}
		])
	})
})
