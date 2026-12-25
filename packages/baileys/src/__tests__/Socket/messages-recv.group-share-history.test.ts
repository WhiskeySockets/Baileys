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
				propertyUpdateTime: 1700000000,
				author: '99999@lid',
				authorPn: '5511999999999@s.whatsapp.net'
			}
		])
	})

	it('ignores an id that is not a group and drops non-string updater fields', async () => {
		sendNode.mockResolvedValue(undefined)
		const sock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
		const seen: unknown[] = []
		const listener = (update: unknown) => seen.push(update)
		ev.on('groups.update', listener)
		const notify = (id: string, updatedBy: unknown) =>
			sock.ws.emit(
				'CB:notification',
				mexNotification('NotificationGroupMemberShareGroupHistoryModePropertyUpdate', {
					xwa2_notify_group_on_prop_change: {
						id,
						update_time: '1700000000000',
						properties: { member_share_group_history_mode: 'ADMIN_SHARE' },
						updated_by: updatedBy
					}
				})
			)

		notify('not-a-jid', { id: '99999@lid' })
		notify('120363000000000000@g.us', { id: 42, pn: { x: 1 } })
		for (let i = 0; i < 50 && !seen.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
		await new Promise(resolve => setTimeout(resolve, 20))
		ev.off('groups.update', listener)

		expect(seen).toEqual([
			[{ id: '120363000000000000@g.us', memberShareGroupHistoryMode: 'admin_share', propertyUpdateTime: 1700000000 }]
		])
	})

	it('ignores a group that shouldIgnoreJid filters out', async () => {
		sendNode.mockResolvedValue(undefined)
		const sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			shouldIgnoreJid: jid => jid === '120363000000000001@g.us'
		})
		const seen: unknown[] = []
		const listener = (update: unknown) => seen.push(update)
		ev.on('groups.update', listener)
		for (const id of ['120363000000000001@g.us', '120363000000000002@g.us']) {
			sock.ws.emit(
				'CB:notification',
				mexNotification('NotificationGroupMemberShareGroupHistoryModePropertyUpdate', {
					xwa2_notify_group_on_prop_change: { id, properties: { member_share_group_history_mode: 'ADMIN_SHARE' } }
				})
			)
		}

		for (let i = 0; i < 50 && !seen.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
		await new Promise(resolve => setTimeout(resolve, 20))
		ev.off('groups.update', listener)

		expect(seen).toEqual([[{ id: '120363000000000002@g.us', memberShareGroupHistoryMode: 'admin_share' }]])
	})
})

it('emits only valid community ownership transfers, including older user_jid updates', async () => {
	sendNode.mockResolvedValue(undefined)
	const sock = makeMessagesRecvSocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		shouldIgnoreJid: jid => jid === '102@g.us'
	})
	const listener = jest.fn()
	const owners = jest.fn()
	ev.on('community.owner.update', owners)
	ev.on('groups.update', listener)
	const emit = (id: string, role: unknown, update_time?: string) =>
		sock.ws.emit(
			'CB:notification',
			mexNotification('NotificationCommunityOwnerUpdate', {
				xwa2_notify_group_on_participants_roles_change: {
					id,
					update_time,
					updated_by: { id: '1@lid', pn: '2@s.whatsapp.net' },
					role_updates: [role]
				}
			})
		)
	try {
		const role = { new_role: 'SUPERADMIN_MEMBER', user_jid: '7@lid' }
		emit('100@g.us', role)
		emit('100@g.us', { ...role, new_role: 'ADMIN_MEMBER' }, '123400')
		emit('100@g.us', { ...role, user_jid: 'bad' }, '123400')
		emit('102@g.us', role, '123400')
		emit('100@g.us', { ...role, user: { jid: '8:4@lid' } }, '123400')
		emit('101@g.us', role, '124500')
		await new Promise(resolve => setImmediate(resolve))
		expect(owners.mock.calls).toEqual([
			[{ id: '100@g.us', oldOwner: '1@lid', newOwner: '8@lid', timestamp: 123 }],
			[{ id: '101@g.us', oldOwner: '1@lid', newOwner: '7@lid', timestamp: 124 }]
		])
		// clears the former owner's number, username and country in stored metadata
		expect(listener.mock.calls[0]).toStrictEqual([
			[expect.objectContaining({ ownerPn: undefined, ownerUsername: undefined, owner_country_code: undefined })]
		])
		expect(listener.mock.calls).toEqual([
			[[{ id: '100@g.us', owner: '8@lid', author: '1@lid', authorPn: '2@s.whatsapp.net' }]],
			[[{ id: '101@g.us', owner: '7@lid', author: '1@lid', authorPn: '2@s.whatsapp.net' }]]
		])
	} finally {
		ev.off('groups.update', listener)
		ev.off('community.owner.update', owners)
	}
})
