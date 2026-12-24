import { describe, expect, it } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { proto } from 'protococktail'
import type { AuthenticationCreds, BaileysEventEmitter, BaileysEventMap, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import processMessage from '../../Utils/process-message'

const logger = P({ level: 'silent' })

const makeHistoryNotificationMsg = (
	id: string,
	syncType: proto.HistorySync.HistorySyncType,
	inlinePayload?: Uint8Array
): WAMessage => {
	const compressed =
		inlinePayload ??
		deflateSync(
			proto.HistorySync.encode({
				syncType,
				conversations:
					syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP
						? [{ id: '5511888888888@s.whatsapp.net', name: 'Alice' }]
						: [],
				pushnames: syncType === proto.HistorySync.HistorySyncType.PUSH_NAME ? [{ id: '1@lid', pushname: 'A' }] : []
			}).finish()
		)

	return {
		key: {
			id,
			fromMe: true,
			remoteJid: '5511999999999@s.whatsapp.net'
		},
		messageTimestamp: 1700000000,
		message: {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
				historySyncNotification: {
					syncType: syncType as unknown as proto.Message.HistorySyncType,
					initialHistBootstrapInlinePayload: compressed
				}
			}
		}
	}
}

describe('processMessage history sync isLatest (#2005)', () => {
	const makeCtx = () => {
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '5511999999999:1@s.whatsapp.net', name: 'Me' }
		}
		const historyEvents: BaileysEventMap['messaging-history.set'][] = []
		ev.on('messaging-history.set', data => historyEvents.push(data))
		ev.on('creds.update', update => Object.assign(creds, update))

		const ctx = {
			shouldProcessHistoryMsg: true,
			placeholderResendCache: undefined,
			ev,
			creds,
			keyStore: {
				get: async () => ({}),
				set: async () => {},
				transaction: async <T>(work: () => Promise<T>) => work()
			} as any,
			signalRepository: {
				lidMapping: {
					storeLIDPNMappings: async () => {},
					getLIDForPN: async () => null
				}
			} as any,
			logger,
			options: {},
			getMessage: async () => undefined
		}

		return { ctx, creds, historyEvents }
	}

	it('keeps isLatest true for INITIAL_BOOTSTRAP even when NON_BLOCKING_DATA and INITIAL_STATUS_V3 arrive first', async () => {
		const { ctx, historyEvents } = makeCtx()

		await processMessage(makeHistoryNotificationMsg('h1', proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA), ctx)
		await processMessage(makeHistoryNotificationMsg('h2', proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3), ctx)
		await processMessage(makeHistoryNotificationMsg('h3', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP), ctx)
		await processMessage(makeHistoryNotificationMsg('h4', proto.HistorySync.HistorySyncType.PUSH_NAME), ctx)
		await processMessage(makeHistoryNotificationMsg('h5', proto.HistorySync.HistorySyncType.RECENT), ctx)

		expect(historyEvents.map(e => ({ syncType: e.syncType, isLatest: e.isLatest }))).toEqual([
			{ syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA, isLatest: false },
			{ syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3, isLatest: false },
			{ syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, isLatest: true },
			{ syncType: proto.HistorySync.HistorySyncType.PUSH_NAME, isLatest: false },
			{ syncType: proto.HistorySync.HistorySyncType.RECENT, isLatest: false }
		])
	})

	it('does not pollute processedHistoryMessages when downloading/inflating a history chunk fails', async () => {
		const { ctx, creds, historyEvents } = makeCtx()

		// Corrupt zlib payload causes downloadAndProcessHistorySyncNotification to throw
		const corrupt = makeHistoryNotificationMsg(
			'h-bad',
			proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
			Buffer.from([1, 2, 3, 4])
		)
		await expect(processMessage(corrupt, ctx)).rejects.toThrow()
		expect(creds.processedHistoryMessages).toHaveLength(0)

		// Retrying with a valid INITIAL_BOOTSTRAP must still report isLatest: true
		await processMessage(makeHistoryNotificationMsg('h-good', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP), ctx)
		expect(historyEvents).toHaveLength(1)
		expect(historyEvents[0]!.isLatest).toBe(true)
		expect(creds.processedHistoryMessages).toHaveLength(1)
	})

	it('gives the flag to one chunk when two are processed at the same time', async () => {
		const { ctx, historyEvents } = makeCtx()

		await Promise.all([
			processMessage(makeHistoryNotificationMsg('h1', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP), ctx),
			processMessage(makeHistoryNotificationMsg('h2', proto.HistorySync.HistorySyncType.RECENT), ctx)
		])

		expect(historyEvents.filter(e => e.isLatest)).toHaveLength(1)
	})

	it('keeps the flag when storing the tokens of the first chunk fails', async () => {
		const { ctx, creds, historyEvents } = makeCtx()
		const { transaction } = ctx.keyStore
		const get = ctx.keyStore.get
		const fail = async () => {
			throw new Error('store down')
		}

		ctx.keyStore.get = fail
		ctx.keyStore.transaction = fail
		const withToken = deflateSync(
			proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{ id: '5511888888888@s.whatsapp.net', tcToken: Buffer.from([1]), tcTokenTimestamp: 1_700_000_000 }
				]
			}).finish()
		)
		const bootstrap = makeHistoryNotificationMsg('h1', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, withToken)
		await expect(processMessage(bootstrap, ctx)).rejects.toThrow('store down')
		expect(creds.processedHistoryMessages).toHaveLength(0)

		Object.assign(ctx.keyStore, { get, transaction })
		await processMessage(bootstrap, ctx)
		expect(historyEvents.map(e => e.isLatest)).toEqual([true])
	})

	it('emits isLatest undefined for ON_DEMAND without touching processedHistoryMessages', async () => {
		const { ctx, creds, historyEvents } = makeCtx()

		await processMessage(makeHistoryNotificationMsg('h-od', proto.HistorySync.HistorySyncType.ON_DEMAND), ctx)
		expect(historyEvents[0]!.isLatest).toBeUndefined()
		expect(creds.processedHistoryMessages).toHaveLength(0)
	})

	it('keeps the newest tcToken when PN and LID chats in one chunk resolve to the same storage JID', async () => {
		const { ctx } = makeCtx()
		const lid = '123456789@lid'
		const pn = '5511888888888@s.whatsapp.net'

		ctx.signalRepository.lidMapping.getLIDForPN = async (jid: string) => (jid === pn ? lid : null)

		const queriedIds: string[][] = []
		const storedWrites: Record<string, unknown>[] = []
		ctx.keyStore.get = async (_type: string, ids: string[]) => {
			queriedIds.push(ids)
			return {}
		}
		ctx.keyStore.set = async (data: { tctoken?: Record<string, unknown> }) => {
			if (data.tctoken) {
				storedWrites.push(data.tctoken)
			}
		}

		const newerToken = Buffer.from([9, 9, 9])
		const olderToken = Buffer.from([1, 1, 1])
		const payload = deflateSync(
			proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{ id: lid, tcToken: newerToken, tcTokenTimestamp: 1_700_000_200, tcTokenSenderTimestamp: 1_700_000_150 },
					{ id: pn, tcToken: olderToken, tcTokenTimestamp: 1_700_000_100 }
				]
			}).finish()
		)

		await processMessage(
			makeHistoryNotificationMsg('h-dedup', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, payload),
			ctx
		)

		expect(queriedIds[0]).toEqual([lid])
		expect(storedWrites).toHaveLength(1)
		expect(storedWrites[0]![lid]).toEqual({
			token: newerToken,
			timestamp: '1700000200',
			senderTimestamp: 1_700_000_150
		})
	})

	it('preserves senderTimestamp when a newer tcToken for the same storage JID appears later in the chunk', async () => {
		const { ctx } = makeCtx()
		const lid = '123456789@lid'
		const pn = '5511888888888@s.whatsapp.net'

		ctx.signalRepository.lidMapping.getLIDForPN = async (jid: string) => (jid === pn ? lid : null)

		const storedWrites: Record<string, unknown>[] = []
		ctx.keyStore.set = async (data: { tctoken?: Record<string, unknown> }) => {
			if (data.tctoken) {
				storedWrites.push(data.tctoken)
			}
		}

		const olderToken = Buffer.from([1, 1, 1])
		const newerToken = Buffer.from([9, 9, 9])
		const payload = deflateSync(
			proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{ id: pn, tcToken: olderToken, tcTokenTimestamp: 1_700_000_100, tcTokenSenderTimestamp: 1_700_000_050 },
					{ id: lid, tcToken: newerToken, tcTokenTimestamp: 1_700_000_200 }
				]
			}).finish()
		)

		await processMessage(
			makeHistoryNotificationMsg('h-dedup-order', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, payload),
			ctx
		)

		expect(storedWrites).toHaveLength(1)
		expect(storedWrites[0]![lid]).toEqual({
			token: newerToken,
			timestamp: '1700000200',
			senderTimestamp: 1_700_000_050
		})
	})
})
