import { Boom } from '@hapi/boom'
import P from 'pino'
import { Writable } from 'stream'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import { makeNonAdminMessageCheck } from '../../Utils/admin-only-groups'
import { handleIdentityChange } from '../../Utils/identity-change-handler'
import type { ILogger } from '../../Utils/logger'
import { MessageRetryManager, RetryReason } from '../../Utils/message-retry-manager'

const makePinoCapture = (level: string) => {
	const lines: string[] = []
	const entries: Array<Record<string, unknown>> = []
	const stream = new Writable({
		write(chunk, _enc, cb) {
			const text = chunk.toString('utf8')
			lines.push(text)
			entries.push(JSON.parse(text))
			cb()
		}
	})
	const logger = P({ level }, stream) as unknown as ILogger
	return { logger, lines, entries }
}

describe('structured log fields', () => {
	it('MessageRetryManager emits structured fields for retry cache, phone requests, and MAC warnings', () => {
		const { logger, lines } = makePinoCapture('debug')
		const manager = new MessageRetryManager(logger, 5)
		const jid = '5511987654321:2@s.whatsapp.net'

		manager.addRecentMessage(jid, 'MSG-123', { conversation: 'hello' })
		manager.schedulePhoneRequest('MSG-123', () => {}, 1000)
		manager.cancelPendingPhoneRequest('MSG-123')
		manager.shouldRecreateSession(jid, true, RetryReason.SignalErrorBadMac)
		manager.clear()

		const out = lines.join('\n')
		expect(out).not.toContain('5511987654321')
		expect(out).toContain('"msgId":"MSG-123"')
		expect(out).toContain('"delayMs":1000')
		expect(out).toContain('"device":2')
		expect(out).toContain('"server":"s.whatsapp.net"')
		expect(out).toContain('"errorCode":"SignalErrorBadMac"')
	})

	it('LIDMappingStore emits structured trace fields with device and counts', async () => {
		const { logger, lines } = makePinoCapture('trace')
		const pn = '5511987654321@s.whatsapp.net'
		const lid = '987654321098765@lid'
		const missingLid = '111222333444555@lid'
		const store = new LIDMappingStore(
			{
				get: async () => ({}),
				set: async () => {},
				isInTransaction: () => false,
				transaction: async work => work()
			},
			logger
		)

		await store.storeLIDPNMappings([{ pn, lid }])
		const resolvedLid = await store.getLIDForPN(pn)
		const resolvedPn = await store.getPNForLID(lid)
		const unmapped = await store.getPNForLID(missingLid)

		expect(resolvedLid).toBe(lid)
		expect(resolvedPn).toBe('5511987654321:0@s.whatsapp.net')
		expect(unmapped).toBeNull()

		const out = lines.join('\n')
		expect(out.length).toBeGreaterThan(0)
		expect(out).not.toContain('5511987654321')
		expect(out).not.toContain('987654321098765')
		expect(out).not.toContain('111222333444555')
		expect(out).toContain('"device":0')
		expect(out).toContain('"count":1')
	})

	it('identity change logs server at info/warn and companion jid at debug', async () => {
		const { logger, entries } = makePinoCapture('debug')
		const samplePn = '5511999887766@s.whatsapp.net'
		const cache = new Map<string, boolean>()

		await handleIdentityChange(
			{
				tag: 'notification',
				attrs: { from: samplePn, type: 'encrypt' },
				content: [{ tag: 'identity', attrs: {} }]
			},
			{
				meId: '5511900001111:1@s.whatsapp.net',
				meLid: '999000999999:1@lid',
				validateSession: async () => ({ exists: true }),
				assertSessions: async () => {
					throw new Error('assert failed')
				},
				onIdentityChange: async () => {
					throw new Boom('hook failed', { data: { jid: samplePn } })
				},
				debounceCache: {
					get: k => cache.get(k),
					set: (k, v) => void cache.set(k, v)
				},
				logger
			}
		)

		const defaultLines = entries.filter(e => Number(e.level) >= 30)
		expect(defaultLines.length).toBe(3)
		expect(JSON.stringify(defaultLines)).not.toContain('5511999887766')
		expect(defaultLines.every(e => e.server === 's.whatsapp.net')).toBe(true)

		const debugHook = entries.find(e => e.level === 20 && e.msg === 'identity change hook failure target')
		expect(debugHook?.jid).toBe(samplePn)
	})

	it('summarizes Boom error data on admin-only group check failures', async () => {
		const { logger, entries } = makePinoCapture('info')
		const groupJid = '120363012345678901@g.us'
		const participant = '999000123456@lid'
		const check = makeNonAdminMessageCheck(
			{
				dropNonAdminMessages: true,
				cachedGroupMetadata: async () => {
					throw new Boom('cache down', { data: { jid: groupJid, participant } })
				}
			},
			{ getLIDForPN: async () => null, getPNForLID: async () => null },
			logger
		)

		await check({
			key: { remoteJid: groupJid, participant, id: 'ADM-1', fromMe: false },
			message: { conversation: 'hi' }
		})

		const serialized = JSON.stringify(entries)
		expect(serialized).not.toContain('120363012345678901')
		expect(serialized).not.toContain('999000123456')
		expect(entries[0]?.msgId).toBe('ADM-1')
	})
})
