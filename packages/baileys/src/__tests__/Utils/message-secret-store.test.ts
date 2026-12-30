import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import { mkdtemp, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import P from 'pino'
import type { proto } from 'protococktail'
import { fileURLToPath } from 'url'
import type {
	BaileysEventEmitter,
	MessageSecretRecord,
	SignalDataTypeMap,
	SignalKeyStore,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { decryptMessageAddon, type MessageAddonDeps } from '../../Utils/message-addon'
import { getMessageSecretKeyId, MessageSecretStore } from '../../Utils/message-secret-store'
import { migrateAuthState } from '../../Utils/migrate-auth-state'
import processMessage from '../../Utils/process-message'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

type AddonVector = { name: string; secret: string; iv: string; ciphertext: string }

const here = dirname(fileURLToPath(import.meta.url))
const kat: { addon: AddonVector[] } = JSON.parse(
	readFileSync(join(here, '../../../../core/test/fixtures/message-secret-kat.json'), 'utf8')
)
const b = (hex: string) => Buffer.from(hex, 'hex')
const vote = kat.addon.find(v => v.name === 'poll-vote-lid')!

const CREATOR_LID = '100000000000001@lid'
const CREATOR_PN = '15550000001@s.whatsapp.net'
const VOTER_LID = '100000000000002@lid'
const VOTER_PN = '15550000002@s.whatsapp.net'
const ME_PN = '15550000009@s.whatsapp.net'
const ME_LID = '100000000000009@lid'
const ME_ID = '15550000009:3@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const PARENT_ID = '3EB0A1B2C3D4E5F60718'

const silent = P({ level: 'silent' })
const settle = () => new Promise(resolve => setImmediate(resolve))

const lidMapping = {
	getLIDForPN: async (pn: string) =>
		[
			[CREATOR_LID, CREATOR_PN],
			[VOTER_LID, VOTER_PN],
			[ME_LID, ME_PN]
		].find(([, p]) => p === pn.replace(/:\d+@/, '@'))?.[0] ?? null,
	getPNForLID: async (lid: string) =>
		[
			[CREATOR_LID, CREATOR_PN],
			[VOTER_LID, VOTER_PN],
			[ME_LID, ME_PN]
		].find(([l]) => l === lid.replace(/:\d+@/, '@'))?.[1] ?? null
}

/** A plain key store over nested objects, like most custom stores */
const memoryKeys = () => {
	const data: { [T in keyof SignalDataTypeMap]?: Record<string, SignalDataTypeMap[T]> } = {}
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket: Record<string, SignalDataTypeMap[typeof type]> = data[type] ?? {}
			return Object.fromEntries(ids.filter(id => bucket[id]).map(id => [id, bucket[id]!]))
		},
		set: async set => {
			for (const type in set) {
				const t = type as keyof SignalDataTypeMap
				const bucket = ((data as Record<string, Record<string, unknown>>)[t] ??= {})
				for (const [id, value] of Object.entries(set[t]!)) {
					if (value) bucket[id] = value
					else delete bucket[id]
				}
			}
		}
	}
	return { store, data }
}

const pollMessage = (secret: Uint8Array): proto.IMessage => ({
	pollCreationMessageV3: { name: 'lunch?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] },
	messageContextInfo: { messageSecret: secret }
})

const parentKey: WAMessageKey = { remoteJid: GROUP, fromMe: false, id: PARENT_ID, participant: CREATOR_LID }

const voteMessage = (target: WAMessageKey = parentKey): proto.IMessage => ({
	pollUpdateMessage: {
		pollCreationMessageKey: target,
		vote: { encPayload: b(vote.ciphertext), encIv: b(vote.iv) },
		senderTimestampMs: 5
	}
})

describe('getMessageSecretKeyId', () => {
	it('joins chat, sender and id without devices', () => {
		expect(
			getMessageSecretKeyId(
				{ remoteJid: GROUP, participant: '100000000000001:12@lid', id: 'ABC', fromMe: false },
				ME_ID
			)
		).toBe(`${GROUP}_${CREATOR_LID}_ABC`)
	})

	it('uses our PN user as the sender of our own messages', () => {
		expect(
			getMessageSecretKeyId({ remoteJid: `${VOTER_PN.split('@')[0]}:2@s.whatsapp.net`, id: 'ABC', fromMe: true }, ME_ID)
		).toBe(`${VOTER_PN}_${ME_PN}_ABC`)
	})

	it('uses the chat as the sender in a 1:1 chat', () => {
		expect(getMessageSecretKeyId({ remoteJid: VOTER_LID, id: 'ABC', fromMe: false }, ME_ID)).toBe(
			`${VOTER_LID}_${VOTER_LID}_ABC`
		)
	})

	it('escapes characters key stores rewrite, and the separator', () => {
		const id = getMessageSecretKeyId({ remoteJid: VOTER_LID, id: 'a_b:c/d\\e%f', fromMe: false }, ME_ID)!
		expect(id).toBe(`${VOTER_LID}_${VOTER_LID}_a%5fb%3ac%2fd%5ce%25f`)
		expect(id).not.toMatch(/[:/\\]/)
	})

	it('returns undefined without an id, or for our message before we know who we are', () => {
		expect(getMessageSecretKeyId({ remoteJid: VOTER_LID, fromMe: false }, ME_ID)).toBeUndefined()
		expect(getMessageSecretKeyId({ remoteJid: VOTER_LID, id: 'A', fromMe: true }, undefined)).toBeUndefined()
	})
})

describe('MessageSecretStore', () => {
	const secret = b(vote.secret)

	it('writes a secret to the key store on the next tick and reads it back from a fresh store', async () => {
		const { store, data } = memoryKeys()
		const a = new MessageSecretStore(store, () => ME_ID, silent)
		a.remember(parentKey, pollMessage(secret), 1700000000)
		expect(data['message-secret']).toBeUndefined()
		await settle()

		const id = getMessageSecretKeyId(parentKey, ME_ID)!
		expect(data['message-secret']![id]).toEqual({ secret, timestampS: 1700000000 })

		const b2 = new MessageSecretStore(store, () => ME_ID, silent)
		expect(await b2.get(parentKey)).toEqual({ messageSecret: secret, timestampS: 1700000000 })
	})

	it('keeps a copy that does not hold a whole buffer pool in memory', async () => {
		const { store, data } = memoryKeys()
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		const received = Buffer.from(secret)
		s.remember(parentKey, pollMessage(received))
		received.fill(0)
		await settle()

		const saved = data['message-secret']![getMessageSecretKeyId(parentKey, ME_ID)!]!.secret
		expect(saved).toEqual(secret)
		expect(saved.buffer.byteLength).toBe(32)
	})

	it('knows a secret it read from the key store when the message passes again', async () => {
		const { store, data } = memoryKeys()
		const id = getMessageSecretKeyId(parentKey, ME_ID)!
		const expiresAtS = Math.floor(Date.now() / 1000) + 86400
		// what a store that keeps plain JSON gives back
		const stored = { secret: secret.toJSON(), timestampS: 1700000000, expiresAtS }
		await store.set({ 'message-secret': { [id]: stored as unknown as MessageSecretRecord } })
		const s = new MessageSecretStore(store, () => ME_ID, silent)

		const { messageSecret } = (await s.get(parentKey))!
		expect(messageSecret).toEqual(secret)
		expect((messageSecret as Uint8Array).buffer.byteLength).toBe(32)

		s.remember(parentKey, pollMessage(secret))
		await settle()
		expect(data['message-secret']![id]).toMatchObject({ timestampS: 1700000000, expiresAtS })
	})

	it('batches writes into one key store call', async () => {
		const { store } = memoryKeys()
		const set = jest.spyOn(store, 'set')
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		for (let i = 0; i < 5; i++) {
			s.remember({ ...parentKey, id: `ID${i}` }, pollMessage(secret))
		}

		await settle()
		expect(set).toHaveBeenCalledTimes(1)
		expect(Object.keys(set.mock.calls[0]![0]['message-secret']!)).toHaveLength(5)
	})

	it('retries only the missing part of a history batch and keeps a newer secret for the same id', async () => {
		const { store, data } = memoryKeys()
		const save = store.set
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		const newer = Buffer.alloc(32, 7)
		const replaced = { ...parentKey, id: 'ID500' }
		const sizes: number[] = []
		store.set = async changes => {
			sizes.push(Object.keys(changes['message-secret'] ?? {}).length)
			if (sizes.length === 2) {
				s.remember(replaced, pollMessage(newer))
				throw new Error('middle batch failed')
			}

			return save(changes)
		}

		for (let i = 0; i < 1_200; i++) s.remember({ ...parentKey, id: `ID${i}` }, pollMessage(secret))
		await s.flush()
		const reader = new MessageSecretStore(store, () => ME_ID, silent)
		const missing = { ...parentKey, id: 'ID501' }
		expect(await reader.get(missing)).toBeUndefined()
		expect((await s.get(missing))?.messageSecret).toEqual(secret)
		expect(Object.keys(data['message-secret'] ?? {})).toHaveLength(701)
		await s.flush()
		expect(sizes).toEqual([500, 500, 200, 1, 499])
		expect(Object.keys(data['message-secret'] ?? {})).toHaveLength(1_200)
		expect((await reader.get(replaced))?.messageSecret).toEqual(newer)
		expect((await reader.get(missing))?.messageSecret).toEqual(secret)
		s.close()
		reader.close()
	})

	it('stores history sync messages', async () => {
		const { store, data } = memoryKeys()
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.rememberMessages([
			{ key: parentKey, message: pollMessage(secret), messageTimestamp: 1700000000 },
			{ key: { ...parentKey, id: 'PLAIN' }, message: { conversation: 'no secret' } }
		])
		await settle()
		expect(Object.keys(data['message-secret']!)).toEqual([getMessageSecretKeyId(parentKey, ME_ID)])
	})

	it('ignores messages without a 32-byte secret and newsletter messages', async () => {
		const { store, data } = memoryKeys()
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.remember(parentKey, { conversation: 'hi' })
		s.remember(parentKey, pollMessage(Buffer.alloc(16)))
		s.remember({ remoteJid: '120363000000000002@newsletter', id: 'N', fromMe: false }, pollMessage(secret))
		await settle()
		expect(data['message-secret']).toBeUndefined()
	})

	it('never throws when the key store fails', async () => {
		const failing: SignalKeyStore = {
			get: async () => {
				throw new Error('read failed')
			},
			set: async () => {
				throw new Error('write failed')
			}
		}
		const warn = jest.fn()
		const s = new MessageSecretStore(
			failing,
			() => ME_ID,
			Object.assign(Object.create(silent) as typeof silent, { warn })
		)
		expect(() => s.remember(parentKey, pollMessage(secret))).not.toThrow()
		await settle()
		await settle()
		expect(warn).toHaveBeenCalled()

		const other = new MessageSecretStore(failing, () => ME_ID, silent)
		await expect(other.get(parentKey)).resolves.toBeUndefined()
	})

	it('writes outside a key store transaction it was queued in', async () => {
		const { store, data } = memoryKeys()
		const keys = addTransactionCapability(store, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const s = new MessageSecretStore(keys, () => ME_ID, silent)
		const id = getMessageSecretKeyId(parentKey, ME_ID)!
		await keys.transaction(async () => {
			s.remember(parentKey, pollMessage(secret))
			await settle()
			await settle()
			// a write that joined the transaction would only reach the store on commit
			expect(data['message-secret']?.[id]).toBeDefined()
		}, 'tx')
	})

	it('retries secrets whose write failed with the next flush', async () => {
		const { store, data } = memoryKeys()
		const set = store.set
		let fail = true
		store.set = async d => {
			if (fail) throw new Error('write failed')
			return set(d)
		}

		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.remember(parentKey, pollMessage(secret))
		await settle()
		await settle()
		expect(data['message-secret']).toBeUndefined()

		fail = false
		s.remember({ ...parentKey, id: 'OTHER' }, pollMessage(secret))
		await settle()
		await settle()
		expect(Object.keys(data['message-secret']!).sort()).toEqual(
			[getMessageSecretKeyId(parentKey, ME_ID), getMessageSecretKeyId({ ...parentKey, id: 'OTHER' }, ME_ID)].sort()
		)
	})

	describe('when it does not keep every secret', () => {
		const META_AI = '867051314767696@bot'
		const messageContextInfo = { messageSecret: secret }
		const chat: WAMessageKey = { remoteJid: VOTER_LID, id: 'M1', fromMe: true }
		const kept: [string, WAMessageKey, proto.IMessage][] = [
			['a poll', parentKey, pollMessage(secret)],
			['a newer poll', parentKey, { pollCreationMessageV3: { name: 'Lunch?' }, messageContextInfo }],
			[
				'a poll in a disappearing chat',
				parentKey,
				{ ephemeralMessage: { message: { pollCreationMessageV3: { name: 'Lunch?' }, messageContextInfo } } }
			],
			['an event', parentKey, { eventMessage: { name: 'Party' }, messageContextInfo }],
			['a message to Meta AI', { ...chat, remoteJid: META_AI }, { conversation: 'Hi', messageContextInfo }],
			[
				'a message that mentions Meta AI',
				parentKey,
				{ extendedTextMessage: { text: '@Meta AI hi', contextInfo: { mentionedJid: [META_AI] } }, messageContextInfo }
			],
			[
				'a photo that replies to Meta AI',
				parentKey,
				{ imageMessage: { contextInfo: { participant: META_AI } }, messageContextInfo }
			],
			['a text that names Meta AI', parentKey, { conversation: '@Meta AI hi', messageContextInfo }],
			[
				'a prompt in a bot wrapper',
				parentKey,
				{ botInvokeMessage: { message: { conversation: 'Hi', messageContextInfo } }, messageContextInfo }
			],
			['a poll from the phone', parentKey, { deviceSentMessage: { message: pollMessage(secret) }, messageContextInfo }],
			[
				'a message with bot details',
				chat,
				{ conversation: 'Hi', messageContextInfo: { ...messageContextInfo, botMetadata: { personaId: 'p' } } }
			]
		]
		const dropped: [string, WAMessageKey, proto.IMessage][] = [
			['a text', chat, { conversation: 'Hi', messageContextInfo }],
			[
				'a text that mentions a person',
				parentKey,
				{ extendedTextMessage: { text: '@you', contextInfo: { mentionedJid: [VOTER_LID] } }, messageContextInfo }
			],
			['a photo', parentKey, { imageMessage: {}, messageContextInfo }]
		]

		it.each(kept)('saves the secret of %s', async (_, key, message) => {
			const { store, data } = memoryKeys()
			const s = new MessageSecretStore(store, () => ME_ID, silent, undefined, false)
			s.remember(key, message)
			await settle()
			expect(Object.keys(data['message-secret'] ?? {})).toEqual([getMessageSecretKeyId(key, ME_ID)])
		})

		it.each(dropped)('keeps the secret of %s neither in the key store nor in memory', async (_, key, message) => {
			const { store, data } = memoryKeys()
			const s = new MessageSecretStore(store, () => ME_ID, silent, undefined, false)
			s.remember(key, message)
			expect(await s.get(key)).toBeUndefined()
			await settle()
			expect(data['message-secret']).toBeUndefined()

			const all = new MessageSecretStore(store, () => ME_ID, silent)
			all.remember(key, message)
			await settle()
			expect(Object.keys(data['message-secret']!)).toHaveLength(1)
		})
	})

	it('reads a secret that left memory before its write finished', async () => {
		const { store } = memoryKeys()
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		// one more than the in-memory cache holds, all queued in the same tick
		for (let i = 0; i <= 1024; i++) s.remember({ ...parentKey, id: `ID${i}` }, pollMessage(secret))
		expect(await s.get({ ...parentKey, id: 'ID0' })).toEqual({ messageSecret: secret, timestampS: undefined })
		await settle()
	})

	it('lets the event loop go on between the writes of a history sync, until the connection ends', async () => {
		const { store, data } = memoryKeys()
		const set = store.set
		let turn = 0
		let isOpen = true
		const turnOfWrite: number[] = []
		store.set = async d => {
			turnOfWrite.push(turn)
			return set(d)
		}

		// every write is long enough for a break
		let now = 0
		const clock = jest.spyOn(performance, 'now').mockImplementation(() => (now += 10))
		const s = new MessageSecretStore(
			store,
			() => ME_ID,
			silent,
			undefined,
			true,
			() => isOpen
		)
		const remember = (part: string) =>
			s.rememberMessages(
				Array.from({ length: 1_200 }, (_, i) => ({
					key: { ...parentKey, id: `${part}${i}` },
					message: pollMessage(Buffer.alloc(32, `secret ${i} `))
				}))
			)
		try {
			remember('A')
			for (; turn < 20; turn++) await settle()
			expect(turnOfWrite).toHaveLength(3)
			expect(new Set(turnOfWrite).size).toBe(3)

			// the connection ends in the first break
			turnOfWrite.length = 0
			remember('B')
			while (!turnOfWrite.length) await settle()
			isOpen = false
			turn++
			await s.finish()
			expect(turnOfWrite).toEqual([turn - 1, turn, turn])
			expect(Object.keys(data['message-secret']!)).toHaveLength(2_400)
		} finally {
			clock.mockRestore()
		}
	})

	it('saves secrets on its own when the connection ends inside a transaction', async () => {
		const { store, data } = memoryKeys()
		const keys = addTransactionCapability(store, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const s = new MessageSecretStore(keys, () => ME_ID, silent)
		const end = async (id: string) => {
			s.rememberMessages([{ key: { ...parentKey, id }, message: pollMessage(Buffer.alloc(32, id)) }])
			await s.finish()
		}

		const rolledBack = keys.transaction(async () => {
			await end('A')
			throw new Error('rolled back')
		}, 'app')
		await expect(rolledBack).rejects.toThrow('rolled back')

		let late: Promise<void> | undefined
		await keys.transaction(async () => {
			late = settle().then(() => end('B'))
		}, 'app')
		await late
		expect(Object.keys(data['message-secret'] ?? {})).toHaveLength(2)
	})

	it('does not hold up the end of the connection for a slow key store', async () => {
		const { store } = memoryKeys()
		let finishWrite = () => {}

		store.set = () => new Promise<void>(resolve => (finishWrite = resolve))
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.rememberMessages([{ key: parentKey, message: pollMessage(Buffer.alloc(32, 'secret')) }])
		await s.finish()
		finishWrite()
		await s.flush()
	})

	it('loses no secret that comes while earlier ones are being written, also when a write fails', async () => {
		const { store, data } = memoryKeys()
		const set = store.set
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		let calls = 0
		store.set = async d => {
			await settle()
			if (++calls % 3 === 0) throw new Error('write failed')
			return set(d)
		}

		const total = 1_200 // more than the in-memory cache holds
		const secretOf = (i: number) => Buffer.alloc(32, `secret ${i} `)
		// collected, as an `expect` for each would take most of the time
		const unreadable: number[] = []
		const unsaved: number[] = []
		for (let i = 0; i < total; i++) {
			s.remember({ ...parentKey, id: `ID${i}` }, pollMessage(secretOf(i)))
			// some come together, some during a write, and some when nothing is left to write
			if (i % 7 === 0) await settle()
			if (i % 101 === 0) for (let n = 0; n < 8; n++) await settle()
			const past = Math.floor(i / 2)
			const found = (await s.get({ ...parentKey, id: `ID${past}` }))?.messageSecret
			if (!found || !secretOf(past).equals(found as Uint8Array)) unreadable.push(past)
		}

		for (let n = 0; n < 4; n++) await s.flush()
		s.close()
		const stored = data['message-secret']!
		expect(Object.keys(stored)).toHaveLength(total)
		for (let i = 0; i < total; i++) {
			const id = getMessageSecretKeyId({ ...parentKey, id: `ID${i}` }, ME_ID)!
			if (!stored[id] || !secretOf(i).equals(stored[id].secret)) unsaved.push(i)
		}

		expect({ unreadable, unsaved }).toEqual({ unreadable: [], unsaved: [] })
	})

	it('reads a secret that left the cache while it is being written', async () => {
		const { store, data } = memoryKeys()
		const set = store.set
		let started!: () => void
		let finish!: () => void
		const writing = new Promise<void>(resolve => (started = resolve))
		const gate = new Promise<void>(resolve => (finish = resolve))
		store.set = async d => {
			started()
			await gate
			return set(d)
		}

		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.remember({ ...parentKey, id: 'OLDEST' }, pollMessage(secret))
		await writing
		// as many as the cache holds, so the oldest one is only in the running write now
		for (let i = 0; i < 1024; i++) s.remember({ ...parentKey, id: `ID${i}` }, pollMessage(secret))
		expect(data['message-secret']).toBeUndefined()
		expect(await s.get({ ...parentKey, id: 'OLDEST' })).toEqual({ messageSecret: secret, timestampS: undefined })

		finish()
		await s.flush()
		s.close()
		expect(Object.keys(data['message-secret']!)).toHaveLength(1025)
	})

	it('does not retry an older record after a newer one was written', async () => {
		const { store, data } = memoryKeys()
		const set = store.set
		let calls = 0
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		store.set = async d => {
			if (++calls === 1) {
				// the same message passes again with an expiry while the first write fails
				s.remember(parentKey, pollMessage(secret), 1700000000, 86400)
				throw new Error('write failed')
			}

			return set(d)
		}

		s.remember(parentKey, pollMessage(secret))
		await settle()
		await settle()
		await s.flush()
		s.close()
		expect(data['message-secret']![getMessageSecretKeyId(parentKey, ME_ID)!]).toEqual({
			secret,
			timestampS: 1700000000,
			expiresAtS: 1700000000 + 86400
		})
	})

	it('retries a failed write on its own until it goes through, and stops when closed', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
		try {
			const { store, data } = memoryKeys()
			const set = store.set
			let fail = true
			store.set = async d => {
				if (fail) throw new Error('write failed')
				return set(d)
			}

			const s = new MessageSecretStore(store, () => ME_ID, silent)
			s.remember(parentKey, pollMessage(secret))
			await settle()
			await settle()
			expect(data['message-secret']).toBeUndefined()

			fail = false
			await jest.advanceTimersByTimeAsync(1000)
			expect(Object.keys(data['message-secret']!)).toEqual([getMessageSecretKeyId(parentKey, ME_ID)])

			fail = true
			s.remember({ ...parentKey, id: 'OTHER' }, pollMessage(secret))
			await settle()
			await settle()
			s.close()
			fail = false
			await jest.advanceTimersByTimeAsync(120_000)
			expect(Object.keys(data['message-secret']!)).toHaveLength(1)
		} finally {
			jest.useRealTimers()
		}
	})

	it('retries a retained write on reopen without another message', async () => {
		const { store, data } = memoryKeys()
		const { set } = store
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		store.set = async () => {
			throw new Error('offline')
		}

		s.remember(parentKey, pollMessage(secret))
		await settle()
		await settle()
		s.close()
		expect(data['message-secret']).toBeUndefined()
		store.set = set
		s.reopen()
		await settle()
		await settle()
		expect(data['message-secret']).toBeDefined()
		expect(s.whenSaved()).toBeUndefined()
		s.close()
	})

	it('ends whenSaved() with the secrets queued before it, while a later one still waits', async () => {
		const { store } = memoryKeys()
		const { set } = store
		const writes: (() => void)[] = []
		store.set = async changes => {
			await new Promise<void>(resolve => writes.push(resolve))
			await set(changes)
		}

		const s = new MessageSecretStore(store, () => ME_ID, silent)
		const done: string[] = []
		expect(s.whenSaved()).toBeUndefined()
		// the first write has 500 of them
		for (let i = 0; i < 501; i++) s.remember({ ...parentKey, id: `M${i}` }, pollMessage(secret))
		await settle()
		void s.whenSaved()!.then(() => done.push('all'))
		writes[0]!()
		await settle()
		expect(done).toEqual([])
		// comes during the second write
		void s.whenSaved()!.then(() => done.push('second'))
		s.remember({ ...parentKey, id: 'LATER' }, pollMessage(secret))
		writes[1]!()
		await settle()
		expect(done).toEqual(['all', 'second'])
		expect(writes).toHaveLength(3)
		writes[2]!()
		await settle()
		expect(s.whenSaved()).toBeUndefined()
	})

	it('ends whenSaved() when a secret is deleted, and not when its write fails', async () => {
		const { store } = memoryKeys()
		const { set } = store
		store.set = async () => {
			throw new Error('write failed')
		}

		const s = new MessageSecretStore(store, () => ME_ID, silent)
		let isDone = false
		s.remember(parentKey, pollMessage(secret))
		void s.whenSaved()!.then(() => (isDone = true))
		await settle()
		await settle()
		expect(isDone).toBe(false)
		store.set = set
		await s.forget([parentKey])
		await settle()
		expect(isDone).toBe(true)
		s.close()
	})

	it('adds a send time and expiry a later pass of the same message carries', async () => {
		const { store, data } = memoryKeys()
		const s = new MessageSecretStore(store, () => ME_ID, silent)
		s.remember(parentKey, pollMessage(secret))
		await settle()
		s.remember(parentKey, pollMessage(secret), 1700000000, 86400)
		await settle()
		expect(data['message-secret']![getMessageSecretKeyId(parentKey, ME_ID)!]).toEqual({
			secret,
			timestampS: 1700000000,
			expiresAtS: 1700000000 + 86400
		})
	})
})

describe('addon decryption with stored secrets', () => {
	const deps = (overrides: Partial<MessageAddonDeps>): MessageAddonDeps => ({
		me: { id: ME_ID, lid: `${ME_LID.split('@')[0]}:3@lid` },
		getParent: async () => undefined,
		lidMapping,
		logger: silent,
		...overrides
	})
	const input = (target: WAMessageKey = parentKey) => ({
		key: { remoteJid: GROUP, fromMe: false, id: 'ADDON_1', participant: VOTER_LID },
		message: voteMessage(target)
	})

	it("decrypts a vote on someone else's poll when getMessage returns nothing", async () => {
		const { store } = memoryKeys()
		const secrets = new MessageSecretStore(store, () => ME_ID, silent)
		secrets.remember(parentKey, pollMessage(b(vote.secret)))
		await settle()

		const getParent = jest.fn(async () => undefined)
		const result = await decryptMessageAddon(
			input(),
			deps({ getParent, getStoredParent: key => new MessageSecretStore(store, () => ME_ID).get(key) })
		)
		expect(result).toMatchObject({ ok: true, kind: 'pollVote' })
		expect(getParent).not.toHaveBeenCalled()
	})

	it('decrypts a vote while its parent is waiting for a later history write outside the recent cache', async () => {
		const { store, data } = memoryKeys()
		const save = store.set
		let resume!: () => void
		const paused = new Promise<void>(resolve => (resume = resolve))
		store.set = async changes => {
			await paused
			return save(changes)
		}

		const secrets = new MessageSecretStore(store, () => ME_ID, silent)
		const poll = pollMessage(b(vote.secret))
		for (let i = 0; i < 500; i++) secrets.remember({ ...parentKey, id: `BEFORE${i}` }, poll)
		secrets.remember(parentKey, poll)
		for (let i = 0; i < 1024; i++) secrets.remember({ ...parentKey, id: `AFTER${i}` }, poll)
		await settle()
		try {
			const result = await decryptMessageAddon(input(), deps({ getStoredParent: key => secrets.get(key) }))
			expect(result).toMatchObject({ ok: true, kind: 'pollVote' })
			expect(data['message-secret']).toBeUndefined()
		} finally {
			resume()
			await secrets.flush()
			secrets.close()
		}

		expect(Object.keys(data['message-secret'] ?? {})).toHaveLength(1525)
	})

	it('finds a secret stored under the LID/PN alternate of the sender', async () => {
		const { store } = memoryKeys()
		const secrets = new MessageSecretStore(store, () => ME_ID, silent)
		secrets.remember({ ...parentKey, participant: CREATOR_PN }, pollMessage(b(vote.secret)))
		await settle()

		const result = await decryptMessageAddon(
			input(),
			deps({ getStoredParent: key => new MessageSecretStore(store, () => ME_ID).get(key) })
		)
		expect(result).toMatchObject({ ok: true, kind: 'pollVote' })
	})

	it('falls back to getMessage when the secret is not stored', async () => {
		const { store } = memoryKeys()
		const getParent = jest.fn(async (key: WAMessageKey) =>
			key.id === PARENT_ID ? { messageSecret: b(vote.secret) } : undefined
		)
		const result = await decryptMessageAddon(
			input(),
			deps({ getParent, getStoredParent: key => new MessageSecretStore(store, () => ME_ID).get(key) })
		)
		expect(result).toMatchObject({ ok: true, kind: 'pollVote' })
		expect(getParent).toHaveBeenCalled()
	})
})

describe('processMessage stores secrets', () => {
	const creds = { ...initAuthCreds(), me: { id: ME_ID, lid: ME_LID, name: 'me' } }
	const run = async (message: WAMessage, secrets: MessageSecretStore) => {
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const updates: unknown[] = []
		ev.on('messages.update', (data: unknown) => updates.push(data))
		await processMessage(message, {
			shouldProcessHistoryMsg: false,
			ev,
			creds,
			keyStore: {} as never,
			signalRepository: { lidMapping } as never,
			logger: silent,
			options: {},
			getMessage: async () => undefined,
			messageSecretStore: secrets
		})
		return updates
	}

	it('of a received poll, so a later vote decrypts without getMessage', async () => {
		const { store, data } = memoryKeys()
		const secrets = new MessageSecretStore(store, () => ME_ID, silent)

		await run({ key: parentKey, message: pollMessage(b(vote.secret)), messageTimestamp: 1700000000 }, secrets)
		await settle()
		expect(data['message-secret']?.[getMessageSecretKeyId(parentKey, ME_ID)!]).toBeDefined()

		const updates = await run(
			{
				key: { remoteJid: GROUP, fromMe: false, id: 'ADDON_1', participant: VOTER_LID },
				message: voteMessage(),
				messageTimestamp: 1700000100
			},
			// a new store instance so the read goes to the key store, not memory
			new MessageSecretStore(store, () => ME_ID, silent)
		)
		expect(updates).toHaveLength(1)
	})
})

describe('bundled key stores accept message-secret records', () => {
	const id = getMessageSecretKeyId({ remoteJid: GROUP, participant: CREATOR_LID, id: 'a_b:c/d', fromMe: false }, ME_ID)!
	const record: MessageSecretRecord = { secret: Buffer.alloc(32, 7), timestampS: 1700000000 }
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'baileys-msg-secret-'))
	})
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('useMultiFileAuthState round-trips and lists the record under its id', async () => {
		const { state } = await useMultiFileAuthState(dir)
		const keys = state.keys
		await keys.set({ 'message-secret': { [id]: record } })
		const { [id]: read } = await keys.get('message-secret', [id])
		expect(Buffer.from(read!.secret).equals(Buffer.from(record.secret))).toBe(true)
		expect(read!.timestampS).toBe(record.timestampS)

		const ids: string[] = []
		for await (const listed of keys.listIds!('message-secret')) ids.push(listed)
		expect(ids).toEqual([id])
		expect((await readdir(dir)).filter(f => f.startsWith('message-secret-'))).toHaveLength(1)
	})

	it('useSqliteAuthState round-trips the record', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		try {
			await state.keys.set({ 'message-secret': { [id]: record } })
			const { [id]: read } = await state.keys.get('message-secret', [id])
			expect(Buffer.from(read!.secret).equals(Buffer.from(record.secret))).toBe(true)
			expect(read!.timestampS).toBe(record.timestampS)
		} finally {
			close()
		}
	})

	it('migrateAuthState copies message-secret records', async () => {
		const src = await useMultiFileAuthState(dir)
		await src.state.keys.set({ 'message-secret': { [id]: record } })
		const dst = await useSqliteAuthState({ dbPath: ':memory:' })
		try {
			const result = await migrateAuthState({ from: src.state, to: dst.state, verify: true })
			expect(result.counts['message-secret']).toBe(1)
			expect(result.verified).toBe(true)
			const { [id]: read } = await dst.state.keys.get('message-secret', [id])
			expect(Buffer.from(read!.secret).equals(Buffer.from(record.secret))).toBe(true)
		} finally {
			dst.close()
		}
	})
})
