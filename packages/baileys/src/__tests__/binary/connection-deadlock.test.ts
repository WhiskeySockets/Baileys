import { jest } from '@jest/globals'
import type { WAMessage } from '../..'
import { mockWebSocket } from '../TestUtils/mock-web-socket'

mockWebSocket()
const { proto } = await import('../..')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

describe('Connection Deadlock Test', () => {
	it('should not deadlock when history sync is disabled', async () => {
		const { state, clear } = await makeSession()

		state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			shouldSyncHistoryMessage: () => false
		})
		// only the mock can tell
		expect(sock.ws.connect).toHaveBeenCalledTimes(1)

		const regularMessageListener = jest.fn()
		sock.ev.on('messages.upsert', regularMessageListener)

		// 1. Simulate receiving pending notifications. This activates the buffer.
		sock.ev.emit('connection.update', { receivedPendingNotifications: true })

		// 2. Now, emit a regular message. Because the previous step should have
		// flushed the buffer, this message should be processed immediately.
		const regularMessage = proto.WebMessageInfo.fromObject({
			key: { remoteJid: '1234567890@s.whatsapp.net', fromMe: false, id: 'REGULAR_MSG_1' },
			messageTimestamp: Date.now() / 1000,
			message: { conversation: 'Hello, world!' }
		}) as WAMessage
		sock.ev.emit('messages.upsert', { messages: [regularMessage], type: 'notify' })
		// Wait for the event loop to process any final events.
		await new Promise(resolve => setTimeout(resolve, 50))

		// 3. Check if the regular message listener was called.
		expect(regularMessageListener).toHaveBeenCalledTimes(1)
		expect(regularMessageListener).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: expect.arrayContaining([
					expect.objectContaining({
						key: regularMessage.key
					})
				]),
				type: 'notify'
			})
		)

		await sock.end(new Error('Test completed'))
		await clear()
	})
})
