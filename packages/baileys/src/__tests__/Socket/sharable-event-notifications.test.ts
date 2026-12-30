import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SharableEventNotification, SocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (typeof data === 'string') cb?.()
		else
			void decodeBinaryNode(Buffer.from(data))
				.then(() => cb?.())
				.catch(error => cb?.(error))
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const ME = { id: '15550000001:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test User' }

const mexNotification = (opName: string, data: unknown): BinaryNode => ({
	tag: 'notification',
	attrs: { from: 's.whatsapp.net', type: 'mex', id: `n-${opName}-${Math.random()}`, t: '1700000000' },
	content: [{ tag: 'update', attrs: { op_name: opName }, content: Buffer.from(JSON.stringify({ data })) }]
})

const setup = async (config: Partial<SocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = ME
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({ level: 'silent' })
	const errorSpy = jest.spyOn(logger, 'error')
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		auth: state,
		markOnlineOnConnect: false,
		...config
	})
	const events: SharableEventNotification[] = []
	sock.ev.on('event.notification', notification => events.push(notification))
	const [handleNotification] = sock.ws.listeners('CB:notification')
	if (!handleNotification) throw new Error('missing notification handler')

	const notify = async (node: BinaryNode) => {
		await handleNotification(node)
		sock.ev.flush()
		for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve))
		sock.ev.flush()
	}

	return {
		events,
		errorSpy,
		notify,
		end: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('sharable event MEX notifications', () => {
	it('emits invite and update notifications with full metadata', async () => {
		const t = await setup()
		try {
			await t.notify(
				mexNotification('NotificationEventInvite', {
					xwa2_notify_event_on_invite: {
						event_id: 'evt-1',
						event_name: 'Product Launch',
						description: 'Live demo',
						event_status: 'ACTIVE',
						start_ts_sec: '1900000000',
						end_ts_sec: 1900003600,
						reminder_ts_sec: 1899999100,
						created_ts_sec: 1899900000,
						event_updated_ts_usec: '1899900000000000',
						max_additional_guests: 2,
						creator_lid: '200000000000002',
						location: {
							name: 'HQ',
							address: '1 Main St',
							web_url: 'https://example.com',
							coordinates: { latitude: 37.48, longitude: -122.15 }
						},
						call_link: { token: 'tok-1', media_type: 'VIDEO', is_waiting_room_enabled: true },
						cover_image: { handle: 'h-1', uri: 'https://example.com/cover.jpg', is_preset_image: false }
					}
				})
			)

			await t.notify(
				mexNotification('NotificationEventUpdate', {
					xwa2_notify_event_on_update: {
						event_id: 'evt-1',
						event_name: 'Product Launch (Canceled)',
						event_status: 'CANCELED',
						creator_lid: '200000000000002:0@lid'
					}
				})
			)

			expect(t.events).toEqual([
				{
					type: 'invite',
					eventId: 'evt-1',
					name: 'Product Launch',
					description: 'Live demo',
					status: 'active',
					startTimestamp: 1900000000,
					endTimestamp: 1900003600,
					reminderTimestamp: 1899999100,
					createdTimestamp: 1899900000,
					updatedTimestampUsec: 1899900000000000,
					maxAdditionalGuests: 2,
					creatorLid: '200000000000002@lid',
					location: {
						name: 'HQ',
						address: '1 Main St',
						webUrl: 'https://example.com',
						latitude: 37.48,
						longitude: -122.15
					},
					callLink: { token: 'tok-1', mediaType: 'video', waitingRoomEnabled: true },
					coverImage: { handle: 'h-1', url: 'https://example.com/cover.jpg', isPreset: false }
				},
				{
					type: 'update',
					eventId: 'evt-1',
					name: 'Product Launch (Canceled)',
					status: 'canceled',
					creatorLid: '200000000000002@lid'
				}
			])
		} finally {
			await t.end()
		}
	})

	it('emits rsvp, reminder, delete and invite-remove notifications', async () => {
		const t = await setup()
		try {
			await t.notify(
				mexNotification('NotificationEventRsvp', {
					xwa2_notify_event_on_rsvp: {
						event_id: 'evt-2',
						event_name: 'Dinner',
						creator_lid: '100000000000001@lid',
						invitee_lid: '300000000000003',
						rsvp_status: 'GOING'
					}
				})
			)

			await t.notify(
				mexNotification('NotificationEventReminder', {
					xwa2_notify_event_on_reminder: {
						event_id: 'evt-2',
						event_name: 'Dinner',
						event_status: 'ACTIVE',
						start_ts_sec: 1900000000,
						reminder_type: 'EVENT_STARTING_SOON'
					}
				})
			)

			await t.notify(
				mexNotification('NotificationEventDelete', {
					xwa2_notify_event_on_delete: {
						event_id: 'evt-2',
						event_name: 'Dinner',
						creator_lid: '200000000000002',
						delete_reason: 'DELETED_BY_HOST'
					}
				})
			)

			await t.notify(
				mexNotification('NotificationEventInviteRemove', {
					xwa2_notify_event_on_invite_remove: {
						event_id: 'evt-2',
						event_name: 'Dinner',
						removed_lid: '100000000000001',
						actor_lid: '200000000000002@lid'
					}
				})
			)

			expect(t.events).toEqual([
				{
					type: 'rsvp',
					eventId: 'evt-2',
					name: 'Dinner',
					creatorLid: '100000000000001@lid',
					inviteeLid: '300000000000003@lid',
					rsvpStatus: 'going'
				},
				{
					type: 'reminder',
					eventId: 'evt-2',
					name: 'Dinner',
					status: 'active',
					startTimestamp: 1900000000,
					reminderType: 'eventStartingSoon'
				},
				{
					type: 'delete',
					eventId: 'evt-2',
					name: 'Dinner',
					creatorLid: '200000000000002@lid',
					deleteReason: 'deletedByHost'
				},
				{
					type: 'invite-remove',
					eventId: 'evt-2',
					name: 'Dinner',
					removedLid: '100000000000001@lid',
					actorLid: '200000000000002@lid'
				}
			])
		} finally {
			await t.end()
		}
	})

	it('leaves out notifications that name someone shouldIgnoreJid ignores', async () => {
		const t = await setup({ shouldIgnoreJid: jid => jid === '200000000000002@lid' })
		try {
			await t.notify(
				mexNotification('NotificationEventInvite', {
					xwa2_notify_event_on_invite: { event_id: 'evt-1', creator_lid: '200000000000002' }
				})
			)
			await t.notify(
				mexNotification('NotificationEventRsvp', {
					xwa2_notify_event_on_rsvp: { event_id: 'evt-2', invitee_lid: '200000000000002', rsvp_status: 'GOING' }
				})
			)
			await t.notify(
				mexNotification('NotificationEventInviteRemove', {
					xwa2_notify_event_on_invite_remove: { event_id: 'evt-3', actor_lid: '200000000000002@lid' }
				})
			)
			await t.notify(
				mexNotification('NotificationEventInvite', {
					xwa2_notify_event_on_invite: { event_id: 'evt-4', creator_lid: '300000000000003' }
				})
			)
			await t.notify(
				mexNotification('NotificationEventInviteRemove', {
					xwa2_notify_event_on_invite_remove: {
						event_id: 'evt-5',
						removed_lid: '200000000000002',
						actor_lid: '300000000000003'
					}
				})
			)
			await t.notify(
				mexNotification('NotificationEventRsvp', {
					xwa2_notify_event_on_rsvp: {
						event_id: 'evt-6',
						creator_lid: '200000000000002',
						invitee_lid: '300000000000003'
					}
				})
			)
			expect(t.events.map(({ eventId }) => eventId)).toEqual(['evt-4'])
		} finally {
			await t.end()
		}
	})

	it('keeps answers to your own events when shouldIgnoreJid only allows some contacts', async () => {
		const t = await setup({ shouldIgnoreJid: jid => jid.endsWith('@lid') && jid !== '300000000000003@lid' })
		try {
			await t.notify(
				mexNotification('NotificationEventRsvp', {
					xwa2_notify_event_on_rsvp: {
						event_id: 'evt-7',
						creator_lid: '100000000000001',
						invitee_lid: '300000000000003',
						rsvp_status: 'GOING'
					}
				})
			)
			expect(t.events.map(({ eventId }) => eventId)).toEqual(['evt-7'])
		} finally {
			await t.end()
		}
	})

	it('ignores malformed payloads missing event_id or root field', async () => {
		const t = await setup()
		try {
			await t.notify(mexNotification('NotificationEventInvite', { xwa2_notify_event_on_invite: {} }))
			await t.notify(mexNotification('NotificationEventUpdate', {}))
			await t.notify(mexNotification('NotificationEventRsvp', { xwa2_notify_event_on_rsvp: null }))
			await t.notify(mexNotification('NotificationEventDelete', { xwa2_notify_event_on_delete: { event_id: '' } }))
			await t.notify(mexNotification('NotificationEventReminder', { xwa2_notify_event_on_reminder: 'bad' }))
			await t.notify(mexNotification('NotificationEventInviteRemove', { xwa2_notify_event_on_invite_remove: [] }))

			expect(t.events).toEqual([])
			// a handler that threw would emit nothing either
			expect(t.errorSpy).not.toHaveBeenCalled()
		} finally {
			await t.end()
		}
	})
})
