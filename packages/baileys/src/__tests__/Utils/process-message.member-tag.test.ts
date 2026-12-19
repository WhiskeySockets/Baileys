import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	BaileysEventMap,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { placeholderState } from '../../Utils/placeholder-resend'
import processMessage from '../../Utils/process-message'

const groupJid = '120363000000000000@g.us'
const participant = '1234567890@lid'
const participantAlt = '1234567890@s.whatsapp.net'

const run = async (memberLabel: proto.Message.IProtocolMessage['memberLabel']) => {
	const events = new EventEmitter()
	const updates: BaileysEventMap['group.member-tag.update'][] = []
	events.on('group.member-tag.update', update => updates.push(update))

	const msg: WAMessage = {
		key: { remoteJid: groupJid, participant, participantAlt, fromMe: false, id: 'TAG_MSG_1' },
		message: {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
				memberLabel
			}
		},
		messageTimestamp: 1675888000
	}

	await processMessage(msg, {
		shouldProcessHistoryMsg: false,
		ev: events,
		creds: { ...initAuthCreds(), me: { id: 'me@s.whatsapp.net' } },
		// the label change path never touches the key store or the signal repository
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {} as unknown as SignalRepositoryWithLIDStore,
		logger: P({ level: 'silent' }),
		options: {},
		getMessage: async () => undefined
	})

	return updates
}

describe('processMessage: GROUP_MEMBER_LABEL_CHANGE', () => {
	it('emits group.member-tag.update when a member sets a tag', async () => {
		expect(await run({ label: 'Moderator', labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: 'Moderator', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('emits group.member-tag.update with an empty label when a member removes their tag', async () => {
		expect(await run({ label: '', labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: '', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('emits group.member-tag.update with an empty label when the label field is absent', async () => {
		expect(await run({ labelTimestamp: 1700000000 })).toEqual([
			{ groupId: groupJid, label: '', participant, participantAlt, messageTimestamp: 1675888000 }
		])
	})

	it('does not emit when the protocol message has no memberLabel', async () => {
		expect(await run(undefined)).toEqual([])
	})
})

describe('member tags recovered from the primary phone', () => {
	const setup = (label: string, cached = false, now = () => 0) => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const updates: BaileysEventMap['group.member-tag.update'][] = []
		const upserts: BaileysEventMap['messages.upsert'][] = []
		ev.on('group.member-tag.update', event => updates.push(event))
		ev.on('messages.upsert', event => upserts.push(event))
		const key = { remoteJid: groupJid, participant, fromMe: false, id: 'inner' }
		const tag: WAMessage = {
			key,
			messageTimestamp: 1700000000,
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: { label }
				}
			}
		}
		const cache = () => {
			const items = new Map<string, unknown>()
			const expires = new Map<string, number>()
			return {
				get: <T>(id: string) => (now() < (expires.get(id) ?? 0) ? (items.get(id) as T | undefined) : undefined),
				set: (id: string, value: unknown) => {
					items.set(id, value)
					expires.set(id, now() + 600)
				},
				del: (id: string) => items.delete(id),
				flushAll: () => items.clear()
			}
		}

		const placeholderResendCache = cache()
		if (cached) {
			placeholderState(placeholderResendCache).requests.set(key.id, {
				key: { ...key, participantAlt },
				requestId: 'request'
			})
			placeholderResendCache.set(key.id, {
				key: { ...key, participantAlt },
				messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT
			})
		}

		const me = '111@s.whatsapp.net'
		const context: Parameters<typeof processMessage>[1] = {
			ev,
			creds: { ...initAuthCreds(), me: { id: me } },
			keyStore: {} as SignalKeyStoreWithTransaction,
			signalRepository: {} as SignalRepositoryWithLIDStore,
			placeholderResendCache,
			processedMessageCache: cache(),
			shouldProcessHistoryMsg: false,
			options: {},
			logger: P({ level: 'silent' }),
			getMessage: async () => undefined
		}
		const direct = (message = tag) => processMessage(message, context)
		const phone = (id = 'response', inner = tag, fromMe = true, extra: WAMessage[] = []) => {
			// Model a requested reply after eviction of the original stub.
			const state = placeholderState(placeholderResendCache)
			if (!cached && inner.key.id && !state.requests.has(inner.key.id))
				state.late.set(inner.key.id, { key: inner.key, requestId: 'request' })
			return processMessage(
				{
					key: { remoteJid: me, fromMe, id },
					messageTimestamp: 1700000001,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
							peerDataOperationRequestResponseMessage: {
								stanzaId: 'request',
								peerDataOperationResult: [inner, ...extra].map(item => ({
									placeholderMessageResendResponse: { webMessageInfoBytes: proto.WebMessageInfo.encode(item).finish() }
								}))
							}
						}
					}
				},
				context
			)
		}

		return { direct, phone, tag, updates, upserts, ev, placeholderResendCache }
	}

	it('does not suppress a timed direct copy after an untimed first reply', async () => {
		const { phone, tag, direct, updates } = setup('A', true)
		await phone('response', { ...tag, messageTimestamp: undefined })
		await direct()
		expect(updates.map(e => e.messageTimestamp)).toEqual([1700000000])
	})
	it.each([true, false])('uses only request-bound addresses without a full stub (marker %s)', async marker => {
		const { phone, tag, updates, placeholderResendCache: cache } = setup('A', true)
		if (marker) cache.set('inner', true)
		else cache.del('inner')
		await phone('response', { ...tag, key: { ...tag.key, participant: participantAlt } })
		expect(updates).toMatchObject([{ participant, participantAlt }])
	})
	it('renews the address pair when an update uses a learned address', async () => {
		let time = 0
		const { phone, tag, direct, updates } = setup('A', false, () => time)
		await direct({ ...tag, key: { ...tag.key, id: 'paired', participantAlt } })
		time = 500
		await direct({ ...tag, key: { ...tag.key, id: 'pn', participant: participantAlt }, messageTimestamp: 1700000002 })
		time = 700
		await direct({ ...tag, key: { ...tag.key, id: 'lid', participant }, messageTimestamp: 1700000004 })
		await phone('delayed', { ...tag, key: { ...tag.key, participant: participantAlt }, messageTimestamp: 1700000003 })
		expect(updates).toHaveLength(3)
	})
	it('retries a failed upsert with the same request identity and cached timestamp', async () => {
		const { phone, tag, ev, updates, placeholderResendCache: cache } = setup('A', true)
		cache.set('inner', { key: { ...tag.key, participantAlt }, messageTimestamp: 1700000000 })
		let attempts = 0
		ev.on('messages.upsert', () => {
			if (++attempts === 1) throw new Error('upsert failed')
		})
		const retry = () =>
			phone('response', { ...tag, key: { ...tag.key, participant: participantAlt }, messageTimestamp: undefined })
		try {
			await expect(retry()).rejects.toThrow('upsert failed')
			await retry()
			expect(updates).toMatchObject([{ participant, participantAlt, messageTimestamp: 1700000000 }])
		} finally {
			ev.destroy()
		}
	})
	it('propagates a cache error so the same peer response can be retried', async () => {
		const { phone, updates, placeholderResendCache: cache } = setup('A', true)
		const get = cache.get
		cache.get = () => {
			throw new Error('cache read failed')
		}

		await expect(phone()).rejects.toThrow('cache read failed')
		cache.get = get
		await phone()
		expect(updates).toHaveLength(1)
	})
	it.each(['Moderator', ''])('emits a recovered tag %j once and preserves the upsert', async label => {
		const { phone, updates, upserts } = setup(label, true)
		await phone()
		expect(upserts).toMatchObject([{ requestId: 'request', type: 'notify', messages: [{ key: { participantAlt } }] }])
		expect(updates).toEqual([{ groupId: groupJid, label, participant, participantAlt, messageTimestamp: 1700000000 }])
	})
	it('handles repeated responses without a placeholder and a later direct copy', async () => {
		const { phone, direct, updates } = setup('A')
		await Promise.all([phone(), phone('again')])
		expect(updates).toHaveLength(1)
		await direct()
		expect(updates).toHaveLength(1)
	})
	it('deduplicates a cached tag when the direct copy lacks the alternate address', async () => {
		const { phone, direct, updates } = setup('A', true)
		await phone()
		await direct()
		expect(updates).toHaveLength(1)
	})

	it('matches a phone-number resend after the cached LID metadata is consumed', async () => {
		const { phone, tag, updates, upserts } = setup('A', true)
		const copy = { ...tag, key: { ...tag.key, participant: participantAlt } }
		await phone('first', copy)
		await phone('second', copy)
		expect(upserts.map(event => event.messages[0]?.key.participant)).toEqual([participant, participantAlt])
		expect(updates).toHaveLength(1)
	})

	it('learns the alternate address from a direct copy without emitting again', async () => {
		const { direct, phone, tag, updates } = setup('A')
		const pn = '5555555555@s.whatsapp.net'
		await phone('first')
		await direct({ ...tag, key: { ...tag.key, participant: pn, participantAlt: participant } })
		await phone('second', { ...tag, key: { ...tag.key, participant: pn } })
		expect(updates).toHaveLength(1)
	})

	it('serializes concurrent direct and phone copies with different participant addresses', async () => {
		const { direct, phone, tag, updates } = setup('A')
		await Promise.all([
			direct({ ...tag, key: { ...tag.key, participantAlt } }),
			phone('response', { ...tag, key: { ...tag.key, participant: participantAlt } })
		])
		expect(updates).toHaveLength(1)
	})

	it('keeps unrelated participants and groups separate even with the same message ID', async () => {
		const { phone, tag, updates } = setup('A')
		await phone('first')
		await phone('second', { ...tag, key: { ...tag.key, participant: participantAlt } })
		await phone('third', { ...tag, key: { ...tag.key, remoteJid: '111111@g.us' } })
		expect(updates).toHaveLength(3)
	})

	it('does not replay a tag already seen directly', async () => {
		const { phone, direct, updates } = setup('A')
		await direct()
		await phone()
		expect(updates).toHaveLength(1)
	})
	it('ignores non-self responses, non-group tags and unrelated content', async () => {
		const { phone, tag, updates, upserts } = setup('A')
		await phone('foreign', tag, false)
		expect(upserts).toHaveLength(0)
		await phone('chat', { ...tag, key: { ...tag.key, remoteJid: participant } })
		await phone('text', { ...tag, message: { conversation: 'test' } })
		expect(upserts).toHaveLength(2)
		expect(updates).toHaveLength(0)
	})

	it('learns a LID from a direct duplicate that shares the original PN', async () => {
		const { direct, phone, tag, updates } = setup('A')
		await direct({ ...tag, key: { ...tag.key, participant: participantAlt } })
		await direct({ ...tag, key: { ...tag.key, participantAlt } })
		await phone()
		expect(updates).toHaveLength(1)
	})
	it('does not restore a tag removed after the recovered message was sent', async () => {
		const { direct, phone, tag, updates, upserts } = setup('old')
		await direct({
			...tag,
			key: { ...tag.key, id: 'new' },
			messageTimestamp: 1700000001,
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: { label: '' }
				}
			}
		})
		await phone()
		expect(upserts).toHaveLength(1)
		expect(updates.map(e => e.label)).toEqual([''])
	})
	it.each([{ remoteJid: '222222@g.us' }, { participant: '777@lid' }])(
		'does not consume another placeholder for the same ID (%j)',
		async different => {
			const { phone, tag, updates, placeholderResendCache } = setup('old')
			const other = { key: { ...tag.key, ...different } }
			placeholderResendCache.set('inner', other)
			placeholderState(placeholderResendCache).requests.set('inner', { key: other.key, requestId: 'request' })
			await phone()
			expect(placeholderResendCache.get('inner')).toEqual(other)
			expect(updates).toHaveLength(0)
		}
	)
	it('accepts a newer phone tag after a direct change', async () => {
		const { phone, direct, tag, updates } = setup('A')
		await direct()
		await phone('later', {
			...tag,
			key: { ...tag.key, id: 'next' },
			messageTimestamp: 1700000002,
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: { label: 'B' }
				}
			}
		})
		expect(updates.map(e => e.label)).toEqual(['A', 'B'])
	})

	it('leaves a newer request intact even for the same subject', async () => {
		const { phone, tag, placeholderResendCache, updates } = setup('A', true)
		const requests = placeholderState(placeholderResendCache).requests
		requests.set('inner', { key: tag.key, requestId: 'newer' })
		await phone()
		expect(updates).toHaveLength(0)
		expect(placeholderResendCache.get('inner')).toBeDefined()
		expect(requests.get('inner')?.requestId).toBe('newer')
	})

	it.each([true, false])('finishes a mixed batch and upserts each result once on retry (tag first %s)', async first => {
		const { phone, tag, upserts, ev } = setup('A', true)
		const text = { ...tag, key: { ...tag.key, id: 'text' }, message: { conversation: 'hello' } }
		let attempts = 0
		ev.on('group.member-tag.update', () => {
			if (++attempts === 1) throw new Error('tag failed')
		})
		const deliver = () => phone('batch', first ? tag : text, true, [first ? text : tag])
		try {
			await expect(deliver()).rejects.toThrow('tag failed')
			expect(upserts).toHaveLength(2)
			await deliver()
			expect(upserts).toHaveLength(2)
			expect(attempts).toBe(2)
		} finally {
			ev.destroy()
		}
	})
	it('allows a valid direct copy after a rejected phone timestamp', async () => {
		const { direct, phone, tag, updates } = setup('A', true)
		await direct({ ...tag, key: { ...tag.key, id: 'prior' } })
		await phone('response', { ...tag, messageTimestamp: undefined })
		expect(updates).toHaveLength(1)
		await direct({ ...tag, messageTimestamp: 1700000002 })
		expect(updates).toHaveLength(2)
	})
	it.each(['', 'unknown'])('preserves the upsert but ignores a tag with no matching request (%j)', async id => {
		const { phone, tag, updates, upserts } = setup('A', true)
		await phone('response', { ...tag, key: { ...tag.key, id } })
		expect(upserts).toHaveLength(1)
		expect(updates).toHaveLength(0)
	})
	it('upserts both results but only publishes the requested member with a shared ID', async () => {
		const { phone, tag, updates, upserts } = setup('A')
		const other = { ...tag, key: { ...tag.key, participant: '777@lid' } }
		await phone('response', tag, true, [other])
		expect(upserts).toHaveLength(2)
		expect(updates.map(update => update.participant)).toEqual([participant])
	})
	it('keeps a newer PN-only change when an older LID-only copy arrives', async () => {
		const { direct, phone, tag, updates } = setup('A')
		await direct({ ...tag, key: { ...tag.key, id: 'paired', participantAlt } })
		await direct({ ...tag, key: { ...tag.key, id: 'new', participant: participantAlt }, messageTimestamp: 1700000002 })
		await phone('older', { ...tag, messageTimestamp: 1700000001 })
		expect(updates).toHaveLength(2)
	})
	it('retains the placeholder identity when a listener throws', async () => {
		const { phone, tag, updates, ev, upserts } = setup('A', true)
		let attempts = 0
		ev.on('group.member-tag.update', () => {
			if (++attempts === 1) throw new Error('listener failed')
		})
		const copy = { ...tag, key: { ...tag.key, participant: participantAlt } }
		try {
			await expect(phone('response', copy)).rejects.toThrow('listener failed')
			await phone('response', copy)
			expect(updates[1]).toMatchObject({ participant, participantAlt, messageTimestamp: 1700000000 })
			expect(upserts).toHaveLength(1)
		} finally {
			ev.destroy()
		}
	})
	it('retries a throwing tag listener without repeating the recovered upsert', async () => {
		const { phone, ev, upserts } = setup('A')
		let attempts = 0
		ev.on('group.member-tag.update', () => {
			if (++attempts === 1) throw new Error('listener failed')
		})
		ev.buffer()
		try {
			await expect(phone()).rejects.toThrow('listener failed')
			await phone()
			expect(attempts).toBe(2)
			expect(upserts.map(e => e.requestId)).toEqual(['request'])
		} finally {
			ev.destroy()
		}
	})
})
