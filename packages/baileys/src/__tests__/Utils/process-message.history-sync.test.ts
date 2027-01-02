import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import * as timers from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { proto } from 'protococktail'
import type { AuthenticationCreds, BaileysEventEmitter, BaileysEventMap, LIDMapping, WAMessage } from '../../Types'

// Jest's fake timers don't replace these
const { setTimeout: realWait } = timers
const wait = jest.fn<(ms?: number, value?: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>>()
jest.unstable_mockModule('node:timers/promises', () => ({ ...timers, setTimeout: wait }))
const { LIDMappingStore } = await import('../../Signal/lid-mapping')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeEventBuffer } = await import('../../Utils/event-buffer')
const { default: processMessage } = await import('../../Utils/process-message')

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
	beforeEach(() => {
		wait.mockReset().mockImplementation(realWait)
	})
	// also after a test that ran out of time, which would restore `fetch` too late by itself
	afterEach(() => {
		jest.restoreAllMocks()
	})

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
					getLIDForPN: async () => null,
					getLIDsForPNs: async () => null
				}
			} as any,
			logger,
			options: {},
			getMessage: async () => undefined
		}

		return { ctx, creds, historyEvents }
	}

	it('emits country codes from a history notification without phone numbers or chats', async () => {
		const { ctx, historyEvents } = makeCtx()
		const syncType = proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA
		const accounts = [{ lid: '111@lid', countryCode: 'MY' }]
		const payload = deflateSync(proto.HistorySync.encode({ syncType, accounts }).finish())

		await processMessage(makeHistoryNotificationMsg('h1', syncType, payload), ctx)

		expect(historyEvents).toHaveLength(1)
		expect(historyEvents[0]).toMatchObject({ lidCountryCodes: accounts, lidPnMappings: [], contacts: [] })
	})

	it('keeps the salt out of history events and retains it across chunks without one', async () => {
		const { ctx, creds, historyEvents } = makeCtx()
		const syncType = proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP
		const nctSalt = Buffer.from('history salt')
		const payload = deflateSync(proto.HistorySync.encode({ syncType, nctSalt }).finish())
		await processMessage(makeHistoryNotificationMsg('salt', syncType, payload), ctx)
		await processMessage(makeHistoryNotificationMsg('next', syncType), ctx)
		expect(creds.nctSalt).toEqual(nctSalt)
		expect(historyEvents).toHaveLength(2)
		for (const event of historyEvents) expect(event).not.toHaveProperty('nctSalt')
	})

	it('orders snapshots, edits, clears and removals by the label edit time across addresses', async () => {
		const { ctx } = makeCtx()
		const group = '42@g.us'
		const participant = '5@lid'
		const participantAlt = '6@s.whatsapp.net'
		const seen: BaileysEventMap['group.member-tag.update'][] = []
		ctx.ev.on('group.member-tag.update', event => seen.push(event))
		const syncType = proto.HistorySync.HistorySyncType.RECENT
		const history = (id: string, time: number) =>
			processMessage(
				makeHistoryNotificationMsg(
					id,
					syncType,
					deflateSync(
						proto.HistorySync.encode({
							syncType,
							conversations: [
								{
									id: group,
									participant: [{ userJid: participantAlt, memberLabel: { label: 'Old', labelTimestamp: time } }]
								}
							]
						}).finish()
					)
				),
				ctx
			)
		const change = (id: string, label: string, time: number) =>
			processMessage(
				{
					key: { remoteJid: group, participant, participantAlt, id },
					messageTimestamp: 1000,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
							memberLabel: { label, labelTimestamp: time }
						}
					}
				},
				ctx
			)
		await history('h1', 10)
		await change('clear', '', 30)
		await history('h2', 20)
		await change('stale', 'Stale', 25)
		await change('new', 'New', 40)
		await processMessage(
			{
				key: { remoteJid: group, id: 'remove' },
				messageTimestamp: 50,
				messageStubType: proto.WebMessageInfo.StubType.GROUP_PARTICIPANT_REMOVE,
				messageStubParameters: [JSON.stringify({ id: participant, phoneNumber: participantAlt })]
			},
			ctx
		)
		await history('h3', 45)
		expect(seen.map(u => [u.label, u.labelTimestamp, u.messageTimestamp])).toEqual([
			['Old', 10, undefined],
			['', 30, 1000],
			['New', 40, 1000]
		])
	})

	it('restores unexpired personal statuses in time order across buffered chunks without live upserts', async () => {
		const { ctx } = makeCtx()
		const ev = makeEventBuffer(logger)
		const history: BaileysEventMap['messaging-history.set'][] = []
		const live: WAMessage[] = []
		const remembered: WAMessage[] = []
		const rememberMessages = (messages: Iterable<WAMessage>) => remembered.push(...messages)
		ev.on('messaging-history.set', data => history.push(data))
		ev.on('messages.upsert', data => live.push(...data.messages))
		const syncType = proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3
		const chunk = (id: string, statusV3Messages: proto.IWebMessageInfo[]) =>
			processMessage(
				makeHistoryNotificationMsg(
					id,
					syncType,
					deflateSync(proto.HistorySync.encode({ syncType, statusV3Messages }).finish())
				),
				{ ...ctx, ev, messageSecretStore: { rememberMessages } as any }
			)
		const now = Math.floor(Date.now() / 1000)
		const received = {
			key: { id: 'post' },
			participant: '7@lid',
			messageTimestamp: now - 60,
			message: { conversation: 'post' },
			ignore: true
		}
		const own = {
			key: { id: 'mine', fromMe: true },
			messageTimestamp: now,
			message: { conversation: 'mine' },
			userReceipt: [
				{ userJid: '7@lid', readTimestamp: now },
				{ userJid: '8@lid', readTimestamp: 0 }
			]
		}
		ev.buffer()
		await chunk('one', [
			own,
			own,
			{ ...received, participant: undefined },
			{ ...received, participant: '0@s.whatsapp.net' },
			{ ...received, participant: '9@g.us' },
			{ ...received, key: { id: 'old' }, messageTimestamp: now - 86401 },
			{ ...received, key: { id: 'empty' }, message: undefined }
		])
		await chunk('two', [
			own,
			received,
			{ ...received, key: { id: 'group' }, message: { groupStatusMessageV2: { message: received.message } } },
			{ ...received, key: { id: 'flag' }, message: { imageMessage: { contextInfo: { isGroupStatus: true } } } },
			{
				...received,
				key: { id: 'attr' },
				message: {
					imageMessage: { contextInfo: { statusAttributions: [{ type: proto.StatusAttribution.Type.GROUP_STATUS }] } }
				}
			}
		])
		ev.flush()
		expect(history).toHaveLength(1)
		expect(history[0]?.messages).toEqual([])
		expect(history[0]?.statuses).toMatchObject([
			{
				key: { id: 'post', participant: '7@lid', remoteJid: 'status@broadcast' },
				ignore: true,
				status: proto.WebMessageInfo.Status.READ,
				statusKind: 'personal'
			},
			{ key: { id: 'mine' }, userReceipt: [{ userJid: '7@lid' }] }
		])
		expect(live).toEqual([])
		// their secrets decrypt reactions that arrive later
		expect(remembered.map(({ key }) => key.id)).toEqual(expect.arrayContaining(['mine', 'post']))

		ev.buffer()
		await chunk('three', [
			{ ...own, key: { id: 'new', fromMe: true } },
			{ ...received, key: { id: 'expiring' }, messageTimestamp: now - 86_000 }
		])
		jest.useFakeTimers({ now: (now + 1000) * 1000 })
		ev.flush()
		jest.useRealTimers()
		expect(history[1]?.statuses?.map(({ key }) => key.id)).toEqual(['new'])
	})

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

		const errors: unknown[] = []
		ctx.ev.on('messaging-history.error', data => errors.push(data))

		// Corrupt zlib payload causes downloadAndProcessHistorySyncNotification to throw
		const corrupt = makeHistoryNotificationMsg(
			'h-bad',
			proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
			Buffer.from([1, 2, 3, 4])
		)
		await expect(processMessage(corrupt, ctx)).rejects.toThrow()
		expect(creds.processedHistoryMessages).toHaveLength(0)

		expect(errors).toEqual([
			{
				syncType: proto.Message.HistorySyncType.INITIAL_BOOTSTRAP,
				chunkOrder: undefined,
				retriable: false,
				attempts: 1
			}
		])

		// Retrying with a valid INITIAL_BOOTSTRAP must still report isLatest: true
		await processMessage(makeHistoryNotificationMsg('h-good', proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP), ctx)
		expect(historyEvents).toHaveLength(1)
		expect(historyEvents[0]!.isLatest).toBe(true)
		expect(creds.processedHistoryMessages).toHaveLength(1)
	})

	const remoteHistory = (syncType = proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP) => {
		const msg = makeHistoryNotificationMsg('remote', syncType)
		const notification = msg.message?.protocolMessage?.historySyncNotification
		if (!notification) throw new Error('Missing fixture')
		Object.assign(notification, {
			initialHistBootstrapInlinePayload: undefined,
			chunkOrder: 2,
			directPath: '/history',
			mediaKey: Buffer.alloc(32, 7)
		})
		return msg
	}

	it('reports the original failure when socket teardown cancels the retry delay', async () => {
		const { ctx } = makeCtx()
		const controller = new AbortController()
		const errors: unknown[] = []
		ctx.ev.on('messaging-history.error', data => errors.push(data))
		const error = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
		const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
			setImmediate(() => controller.abort())
			throw error
		})
		await expect(processMessage(remoteHistory(), { ...ctx, options: { signal: controller.signal } })).rejects.toBe(
			error
		)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(errors).toEqual([
			{ syncType: proto.Message.HistorySyncType.INITIAL_BOOTSTRAP, chunkOrder: 2, retriable: false, attempts: 1 }
		])
	})

	it.each(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])(
		'does not wait for another download after %s',
		async code => {
			const { ctx } = makeCtx()
			const error = Object.assign(new TypeError('fetch failed'), {
				cause: Object.assign(new Error('timeout'), { code })
			})
			const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(error)
			await expect(processMessage(remoteHistory(), ctx)).rejects.toBe(error)
			expect(fetchMock).toHaveBeenCalledTimes(1)
		}
	)

	it.each([
		[proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, 3],
		[proto.HistorySync.HistorySyncType.ON_DEMAND, 1]
	] as const)(
		'bounds network retries for history kind %i and reports only the final failure',
		async (syncType, attempts) => {
			const { ctx, historyEvents, creds } = makeCtx()
			const errors: unknown[] = []
			ctx.ev.on('messaging-history.error', data => errors.push(data))
			const msg = remoteHistory(syncType)
			Object.assign(msg.message!.protocolMessage!.historySyncNotification!, { peerDataRequestSessionId: 'request-1' })
			const error = Object.assign(new TypeError('fetch failed'), {
				cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
			})
			const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(error)
			wait.mockResolvedValue(undefined)
			await expect(processMessage(msg, ctx)).rejects.toThrow('fetch failed')
			expect(wait.mock.calls.map(([ms]) => ms)).toEqual([500, 1000].slice(0, attempts - 1))
			expect(fetchMock).toHaveBeenCalledTimes(attempts)
			expect(errors).toEqual([
				{ syncType, chunkOrder: 2, peerDataRequestSessionId: 'request-1', retriable: true, attempts }
			])
			expect(historyEvents).toEqual([])
			expect(creds.processedHistoryMessages).toEqual([])
		}
	)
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

	it('stores the newer tokens of a chunk together with their index, in one write', async () => {
		const { ctx } = makeCtx()
		const jid = (i: number) => `1555555010${i}@s.whatsapp.net`
		const stored: Record<string, unknown> = {
			[jid(0)]: { token: Buffer.from([9]), timestamp: '1700000900' },
			[jid(1)]: { token: Buffer.from([8]), timestamp: '1600000000', senderTimestamp: 5 },
			__index: { token: Buffer.from(JSON.stringify([jid(7)])) }
		}
		const writes: any[] = []
		ctx.keyStore.get = async (type: string, ids: string[]) =>
			type === 'tctoken' ? Object.fromEntries(ids.filter(id => stored[id]).map(id => [id, stored[id]])) : {}
		ctx.keyStore.set = async (data: any) => {
			if (data.tctoken) writes.push(data.tctoken)
		}

		const conversations = [0, 1, 2].map(i => ({
			id: jid(i),
			tcToken: Buffer.from([i]),
			tcTokenTimestamp: 1_700_000_000
		}))
		const syncType = proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP
		const payload = deflateSync(proto.HistorySync.encode({ syncType, conversations }).finish())
		await processMessage(makeHistoryNotificationMsg('h1', syncType, payload), ctx)

		expect(writes).toHaveLength(1)
		const { __index: index, ...tokens } = writes[0]
		expect(tokens).toEqual({
			[jid(1)]: { token: Buffer.from([1]), timestamp: '1700000000', senderTimestamp: 5 },
			[jid(2)]: { token: Buffer.from([2]), timestamp: '1700000000' }
		})
		expect(JSON.parse(Buffer.from(index.token).toString()).sort()).toEqual([jid(1), jid(2), jid(7)])
	})

	describe('looks up the LIDs of chats with a token', () => {
		const known = { pn: '15555550100@s.whatsapp.net', lid: '900000000000100@lid' }
		const found = { pn: '15555550101@s.whatsapp.net', lid: '900000000000101@lid' }
		const other = '15555550102@s.whatsapp.net'

		/** a part of the history with three chats by number, and what the server answers to a lookup */
		const receive = async (lookup: () => Promise<LIDMapping[] | undefined>) => {
			const { ctx, historyEvents } = makeCtx()
			const data: Record<string, Record<string, unknown>> = {
				'lid-mapping': { '15555550100': '900000000000100', '900000000000100_reverse': '15555550100' }
			}
			ctx.keyStore.get = async (type: string, ids: string[]) =>
				Object.fromEntries(ids.filter(id => data[type]?.[id]).map(id => [id, data[type]![id]]))
			ctx.keyStore.set = async (update: Record<string, Record<string, unknown>>) => {
				for (const [type, rows] of Object.entries(update)) data[type] = { ...data[type], ...rows }
			}

			const lookups: string[][] = []
			ctx.signalRepository.lidMapping = new LIDMappingStore(ctx.keyStore, logger, pns => {
				lookups.push(pns)
				return lookup()
			})
			const syncType = proto.HistorySync.HistorySyncType.RECENT
			const conversations = [known.pn, found.pn, other].map(id => ({
				id,
				tcToken: Buffer.from(id),
				tcTokenTimestamp: 1_700_000_000
			}))
			const payload = deflateSync(proto.HistorySync.encode({ syncType, conversations }).finish())
			await processMessage(makeHistoryNotificationMsg('h1', syncType, payload), ctx)
			const tokens = Object.keys(data.tctoken!).filter(id => id !== '__index')
			return { lookups, tokens, chats: historyEvents.map(e => e.chats.map(({ id }) => id)) }
		}

		it('with one request', async () => {
			const { lookups, tokens, chats } = await receive(async () => [found])
			expect(lookups).toEqual([[found.pn, other]])
			expect(tokens).toEqual([known.lid, found.lid, other])
			expect(chats).toEqual([[known.pn, found.pn, other]])
		})

		it('and gives the app the history when that fails', async () => {
			const { lookups, tokens, chats } = await receive(async () => {
				throw new Error('Timed Out')
			})
			expect(lookups).toEqual([[found.pn, other]])
			expect(tokens).toEqual([known.lid, found.pn, other])
			expect(chats).toEqual([[known.pn, found.pn, other]])
		})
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
