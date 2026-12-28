/**
 * M8 — processMessage idempotency guard.
 *
 * A redelivered message (retry-receipt loop, duplicate stanza) previously
 * fully re-processed: duplicate `messages.upsert` emission, doubled history
 * appends, repeated `migrateSession`, clobbered tc-token state.
 *
 * Stage 8 adds an optional `processedMessageCache` to `ProcessMessageContext`.
 * When supplied, a second pass with the same `(msgId, sender)` key short-
 * circuits before any state mutation runs. The test below exercises the
 * guard at the public surface — passes a real cache, calls processMessage
 * twice, asserts no duplicate emission.
 */
import NodeCache from '@cacheable/node-cache'
import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type { AuthenticationCreds, BaileysEventEmitter, CacheStore, WAMessage } from '../../Types'
import { WAMessageStubType } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { claimInboundMessage, isInboundMessageClaimed } from '../../Utils/message-claim'
import processMessage from '../../Utils/process-message'
import { TtlCache } from '../../Utils/ttl-cache'

const silent = P({ level: 'silent' })

const credsWithMe = (): AuthenticationCreds => ({
	...initAuthCreds(),
	me: { id: 'me@s.whatsapp.net' } as any
})

const makeContext = (cache?: CacheStore) => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const emittedUpserts: any[] = []
	const emittedAll: Array<{ event: string; payload: unknown }> = []
	;(events as any).on('messages.upsert', (upsert: any) => emittedUpserts.push(upsert))

	// `processMessage` emits multiple event types depending on the message
	// shape (e.g. `chats.update` for the chat snapshot, plus per-content
	// events for protocol messages). The idempotency contract is that the
	// SECOND pass for the same (msgId, sender) MUST NOT fire any of them,
	// not just `messages.upsert`. Tracking the full emit count lets us
	// assert the absence of duplicate side effects regardless of which
	// branch the test fixture happens to exercise.
	const origEmit = (events as any).emit.bind(events)
	;(events as any).emit = (event: string, ...args: unknown[]) => {
		emittedAll.push({ event, payload: args[0] })
		return origEmit(event, ...args)
	}

	return {
		emittedUpserts,
		emittedAll,
		ctx: {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			processedMessageCache: cache,
			ev: events,
			creds: credsWithMe(),
			keyStore: {} as any,
			signalRepository: {} as any,
			logger: silent,
			options: {},
			getMessage: async () => undefined
		}
	}
}

const realMessage = (id: string): WAMessage => ({
	key: {
		remoteJid: 'chat@s.whatsapp.net',
		fromMe: false,
		id,
		participant: 'sender@s.whatsapp.net'
	},
	message: { conversation: 'hello' },
	messageTimestamp: 1675888000
})

describe('processMessage — idempotency guard (M8)', () => {
	it('skips a second pass with the same (msgId, sender) when the cache is supplied', async () => {
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx, emittedAll } = makeContext(cache)

		const msg = realMessage('msg-1')

		await processMessage(msg, ctx as any)
		const emitsAfterFirst = emittedAll.length

		await processMessage(msg, ctx as any)

		// The guard set the cache entry on the first pass.
		const flag = await cache.get<boolean>('msg-1:chat@s.whatsapp.net:sender@s.whatsapp.net')
		expect(flag).toBe(true)

		// Behavioral contract: a second pass for the same (msgId, sender)
		// MUST NOT trigger ANY new emissions on the event bus. The audit's
		// M8 finding was specifically about duplicate side effects
		// (doubled `messages.upsert`, doubled history appends, repeated
		// session migrations, clobbered tc-token state) — any of which
		// surface as additional events. Asserting only the cache flag
		// would pass even if the second pass fell through and re-emitted.
		expect(emittedAll.length).toBe(emitsAfterFirst)
	})

	it('knows a group message that the phone sent, when the server sends the unreadable one again', async () => {
		const { ctx } = makeContext()
		const ev = makeEventBuffer(silent)
		const got: WAMessage[] = []
		ev.on('messages.upsert', ({ messages }) => void got.push(...messages))
		const key = { remoteJid: '120363000000000000@g.us', fromMe: false, id: 'LOST', participant: '9990002@lid' }
		const info = { key, message: { conversation: 'hello' }, messageTimestamp: 1675888000 }
		const response = {
			key: { remoteJid: 'me@s.whatsapp.net', fromMe: true, id: 'ANSWER' },
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
					peerDataOperationRequestResponseMessage: {
						stanzaId: 'REQUEST',
						peerDataOperationResult: [
							{
								placeholderMessageResendResponse: {
									webMessageInfoBytes: proto.WebMessageInfo.encode(info).finish()
								}
							}
						]
					}
				}
			}
		} as WAMessage

		await processMessage(response, { ...ctx, ev } as unknown as Parameters<typeof processMessage>[1])
		expect(got.map(({ key }) => key.id)).toEqual(['LOST'])
		const unreadable = { key, messageStubType: WAMessageStubType.CIPHERTEXT } as WAMessage
		expect(await isInboundMessageClaimed(unreadable, new TtlCache<boolean>({ stdTTL: 600 }), ctx.creds)).toBe(true)
	})

	it('different (msgId, sender) pairs are independent', async () => {
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx, emittedAll } = makeContext(cache)

		await processMessage(realMessage('msg-1'), ctx as any)
		const afterFirst = emittedAll.length

		await processMessage(realMessage('msg-2'), ctx as any)

		expect(await cache.get<boolean>('msg-1:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBe(true)
		expect(await cache.get<boolean>('msg-2:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBe(true)

		// Different ids → each pass runs independently and produces its
		// own emissions. Pins the dependency on the (msgId, sender) key
		// in the guard, not on some coarser global flag.
		expect(emittedAll.length).toBeGreaterThan(afterFirst)
	})

	it('without the cache, no guard is applied (back-compat)', async () => {
		const { ctx } = makeContext(undefined)
		// Just verify the call doesn't throw with no cache supplied.
		await expect(processMessage(realMessage('msg-1'), ctx as any)).resolves.toBeUndefined()
	})

	it('atomic check-and-set: two concurrent duplicates only fire the work once', async () => {
		// Pre-fix the guard was `await get → if (already) return → await set`.
		// Two simultaneous duplicates could both observe the cache as
		// empty between their own get and set, both pass, both fully
		// process. The Stage 8 round 2 fix wraps the RMW in a
		// per-(msgId, sender) LockManager acquire so only one passes.
		//
		// This test makes the cache's `get` SLOW so the second call's get
		// definitely overlaps the first's set window pre-fix, then asserts
		// that the second call still produced no additional emissions.
		const persisted = new Map<string, boolean>()
		const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
		// `get` and `set` both yield. Specifically `set` yields BEFORE
		// writing the Map, so a second call's `get` running concurrently
		// can resolve while the first's `set` is still in its pre-write
		// await window. Pre-fix that exposes the race; post-fix the
		// LockManager wrap holds the second call at acquire-time so its
		// `get` doesn't run until after the first call's `set` completes.
		const slowCache: CacheStore = {
			async get(key: string) {
				await delay(5)
				return persisted.get(key) as any
			},
			async set(key: string, value: any) {
				await delay(20)
				persisted.set(key, value)
			},
			async del(key: string) {
				persisted.delete(key)
			},
			async flushAll() {
				persisted.clear()
			}
		}

		// Baseline: one solo processMessage run produces some fixed
		// number of emissions. Capture that to anchor the assertion.
		const probeCtx = makeContext(slowCache)
		await processMessage(realMessage('probe'), probeCtx.ctx as any)
		const emitsPerSinglePass = probeCtx.emittedAll.length
		expect(emitsPerSinglePass).toBeGreaterThan(0)

		const { ctx, emittedAll } = makeContext(slowCache)
		const msg = realMessage('race-target')

		// Two concurrent duplicates. Pre-fix the lock the RMW races and
		// BOTH calls fall through to the body, producing ~2× the
		// per-pass emit count. Post-fix the lock serializes them and
		// only the first call's body runs.
		await Promise.all([processMessage(msg, ctx as any), processMessage(msg, ctx as any)])

		expect(emittedAll.length).toBe(emitsPerSinglePass)
	})

	it('rolls back the idempotency marker if processMessage throws so retries can re-enter', async () => {
		// CodeRabbit + cubic P1: the eager `set` in the M8 guard would
		// permanently mark a message as processed even if the body threw.
		// A retry / redelivery for the same id then silently fell into the
		// "already processed" branch and the message was lost. The fix
		// wraps the body in try/catch and `del`s the key on throw.
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx } = makeContext(cache)

		// Make the body throw by handing it a getMessage that itself throws
		// during a path processMessage takes. Easiest: a poll-update path
		// requires getMessage; provide a malformed message with a poll
		// update so processMessage navigates into the failing branch.
		// Simpler: force a throw via a sentinel error in ev.emit.
		;(ctx.ev as any).emit = () => {
			throw new Error('synthetic post-set failure')
		}

		const msg = realMessage('rollback-target')
		await expect(processMessage(msg, ctx as any)).rejects.toThrow('synthetic post-set failure')

		// The marker MUST be gone — otherwise the redelivery path would skip.
		const flag = await cache.get<boolean>('rollback-target:chat@s.whatsapp.net:sender@s.whatsapp.net')
		expect(flag).toBeUndefined()
	})
})

describe('processMessage — idempotency guard and decrypt-failure stubs', () => {
	const key = { remoteJid: 'chat@s.whatsapp.net', fromMe: false, id: 'msg-1', participant: 'sender@s.whatsapp.net' }

	// what messages-recv upserts when decryption fails, before asking the sender to retry
	const ciphertextStub: WAMessage = {
		key,
		messageStubType: WAMessageStubType.CIPHERTEXT,
		messageStubParameters: ['Bad MAC'],
		messageTimestamp: 1675888000
	}

	// the same message, decrypted once the sender answered the retry receipt
	const recovered: WAMessage = {
		key,
		message: {
			reactionMessage: {
				key: { remoteJid: 'chat@s.whatsapp.net', fromMe: true, id: 'target' },
				text: 'ok',
				senderTimestampMs: 1675888000000
			}
		},
		messageTimestamp: 1675888000
	}

	it('applies the message recovered after a decrypt failure', async () => {
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx, emittedAll } = makeContext(cache)

		await processMessage(ciphertextStub, ctx)
		emittedAll.length = 0
		await processMessage(recovered, ctx)

		expect(emittedAll.map(e => e.event)).toContain('messages.reaction')
	})

	it('still skips a redelivery of the recovered message', async () => {
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx, emittedAll } = makeContext(cache)

		await processMessage(ciphertextStub, ctx)
		await processMessage(recovered, ctx)
		emittedAll.length = 0
		await processMessage(recovered, ctx)

		expect(emittedAll).toEqual([])
	})

	it('skips a decrypt-failure stub for a message already processed', async () => {
		const cache = new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore
		const { ctx, emittedAll } = makeContext(cache)
		const logger = P({ level: 'silent' })
		const debug = jest.spyOn(logger, 'debug')
		const skipped = () =>
			debug.mock.calls.filter(([, msg]) => msg === 'processMessage: skipping redelivered message (M8 guard)').length

		await processMessage(recovered, { ...ctx, logger })
		expect(skipped()).toBe(0)
		emittedAll.length = 0
		await processMessage(ciphertextStub, { ...ctx, logger })

		// a stub emits nothing on its own, so check that the guard is what stopped it
		expect(skipped()).toBe(1)
		expect(emittedAll).toEqual([])
	})
})

describe('claimInboundMessage — the receive path claims before it emits', () => {
	const cache = () => new NodeCache<boolean>({ stdTTL: 600, useClones: false }) as unknown as CacheStore

	it('claims a fresh message and returns the key it marked', async () => {
		const store = cache()

		const claim = await claimInboundMessage(realMessage('claim-1'), store, 'me@s.whatsapp.net')

		expect(claim).toEqual({ duplicate: false, key: 'claim-1:chat@s.whatsapp.net:sender@s.whatsapp.net' })
		expect(await store.get<boolean>('claim-1:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBe(true)
	})

	it('reports a redelivered stanza as a duplicate so the caller can skip the emit', async () => {
		const store = cache()

		await claimInboundMessage(realMessage('claim-2'), store, 'me@s.whatsapp.net')
		const second = await claimInboundMessage(realMessage('claim-2'), store, 'me@s.whatsapp.net')

		expect(second).toEqual({ duplicate: true })
	})

	it('lets exactly one of two concurrent duplicates through', async () => {
		const store = cache()

		const claims = await Promise.all([
			claimInboundMessage(realMessage('claim-3'), store, 'me@s.whatsapp.net'),
			claimInboundMessage(realMessage('claim-3'), store, 'me@s.whatsapp.net')
		])

		expect(claims.filter(claim => !claim.duplicate)).toHaveLength(1)
		expect(claims.filter(claim => claim.duplicate)).toHaveLength(1)
	})

	it('does not claim a CIPHERTEXT stub, so the resent copy still goes out', async () => {
		const store = cache()
		const stub = { ...realMessage('claim-4'), messageStubType: WAMessageStubType.CIPHERTEXT }

		expect(await claimInboundMessage(stub, store, 'me@s.whatsapp.net')).toEqual({ duplicate: false })
		expect(await store.get<boolean>('claim-4:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBeUndefined()

		const real = await claimInboundMessage(realMessage('claim-4'), store, 'me@s.whatsapp.net')

		expect(real.duplicate).toBe(false)
	})

	it('claims nothing without a cache or a message id', async () => {
		expect(await claimInboundMessage(realMessage('claim-5'), undefined, 'me@s.whatsapp.net')).toEqual({
			duplicate: false
		})

		const store = cache()
		const noId = { ...realMessage('claim-6'), key: { ...realMessage('claim-6').key, id: undefined } }

		expect(await claimInboundMessage(noId, store, 'me@s.whatsapp.net')).toEqual({ duplicate: false })
		expect(await store.get<boolean>('claim-6:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBeUndefined()
	})

	it('processMessage does not re-claim a key its caller already claimed', async () => {
		const store = cache()
		const { ctx, emittedAll } = makeContext(store)
		const msg = realMessage('claim-7')

		// the receive path claimed it, so processMessage must still run the body
		const claim = await claimInboundMessage(msg, store, 'me@s.whatsapp.net')
		await processMessage(msg, { ...ctx, claimedKey: claim.key } as any)

		expect(emittedAll.length).toBeGreaterThan(0)
		expect(claim.key).toBe('claim-7:chat@s.whatsapp.net:sender@s.whatsapp.net')
	})

	it('releases a key that the caller claimed when the work fails', async () => {
		const store = cache()
		const { ctx } = makeContext(store)
		const msg = realMessage('claim-8')
		const claim = await claimInboundMessage(msg, store, 'me@s.whatsapp.net')
		;(ctx.ev as any).emit = () => {
			throw new Error('synthetic failure')
		}

		await expect(processMessage(msg, { ...ctx, claimedKey: claim.key } as any)).rejects.toThrow('synthetic failure')

		expect(await store.get<boolean>('claim-8:chat@s.whatsapp.net:sender@s.whatsapp.net')).toBeUndefined()
	})
})
