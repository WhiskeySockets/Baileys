import P from 'pino'
import { proto } from 'protococktail'
import type { CacheStore, SignalKeyStore } from '../../Types'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { describeError } from '../../Utils/describe-error'
import { runDetached } from '../../Utils/generics'
import { MessageSecretStore } from '../../Utils/message-secret-store'

const [ALICE, BOB] = ['9990001@lid', '9990002@lid']
const SAVED = 'what the store was told to save'
/** an error like that of a database client, which has the command that failed */
const storeError = () => Object.assign(new RangeError('too large'), { code: 'E_SIZE', command: { args: [SAVED] } })

const makeLog = () => {
	const lines: { msg: string; err?: object }[] = []
	return { lines, logger: P({ level: 'trace' }, { write: line => void lines.push(JSON.parse(line)) }) }
}

describe('describeError', () => {
	it('has what helps to find the cause, but nothing that a store has added', () => {
		const error = storeError()
		const { stack } = error
		expect(describeError(error)).toEqual({ name: 'RangeError', message: 'too large', code: 'E_SIZE', stack })
	})

	it('leaves out what is not of the usual type', () => {
		const data = { args: [SAVED] }
		const error = Object.assign(storeError(), { name: data, message: data, code: data, stack: data })
		expect(JSON.parse(JSON.stringify(describeError(error)))).toEqual({ message: 'an error without a text' })
		expect(describeError(Object.assign(storeError(), { code: 7 }))).toMatchObject({ message: 'too large', code: 7 })
	})

	it.each([
		['text', 'text'],
		[undefined, 'undefined'],
		[null, 'null'],
		[{ command: SAVED }, 'an error without a text'],
		[[SAVED], 'an error without a text'],
		[{ toString: () => SAVED }, 'an error without a text'],
		[Object.create(null), 'an error without a text']
	])('can describe what is no error: %j', (thrown, message) => {
		expect(JSON.parse(JSON.stringify(describeError(thrown)))).toEqual({ message })
	})
})

describe('an error that can not be described', () => {
	const unreadable = Object.defineProperty(new Error(), 'message', {
		get() {
			throw new TypeError('no text')
		}
	})
	const cases: [string, object][] = [
		['has no text', Object.create(null)],
		['fails to give it', unreadable]
	]

	it.each(cases)('is logged when it %s, and goes on as it is', async (_, thrown) => {
		const { lines, logger } = makeLog()
		runDetached(() => Promise.reject(thrown), logger, { op: 'upload' })
		await new Promise(resolve => setTimeout(resolve))
		expect(lines).toMatchObject([{ msg: 'runDetached: detached work rejected', op: 'upload' }])

		const keys: SignalKeyStore = {
			get: async () => ({}),
			set: async () => {
				throw thrown
			}
		}
		const options = { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		const { transaction } = addTransactionCapability(keys, logger, options)
		const failed = transaction(async () => keys.set({}), 'ONE').catch((error: unknown) => error)
		expect(await failed).toBe(thrown)
	})

	it.each(cases)('does not lose the secret of a message when it %s', async (_, thrown) => {
		let isDown = true
		const saved: string[] = []
		const keys: SignalKeyStore = {
			get: async () => ({}),
			set: async data => {
				if (isDown) throw thrown
				saved.push(...Object.keys(data))
			}
		}
		const store = new MessageSecretStore(keys, () => 'me@s.whatsapp.net', makeLog().logger)
		store.remember(
			{ remoteJid: '9990001@lid', id: 'ONE', fromMe: false },
			{ conversation: 'hello', messageContextInfo: { messageSecret: Buffer.alloc(32, 1) } }
		)
		await store.flush()
		isDown = false
		await store.flush()
		store.close()
		expect(saved).toEqual(['message-secret'])
	})
})

describe('the log of keys that could not be saved', () => {
	const expected = { name: 'RangeError', message: 'too large', code: 'E_SIZE', stack: expect.any(String) }

	it('does not have them when a message was received', async () => {
		const repository = {
			decryptMessage: async () => {
				throw storeError()
			}
		} as unknown as SignalRepositoryWithLIDStore
		const { lines, logger } = makeLog()
		const node = {
			tag: 'message',
			attrs: { id: 'ONE', from: ALICE, type: 'text', t: '1700000000' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('hello') }]
		}
		const { fullMessage, decrypt } = decryptMessageNode(node, 'me@s.whatsapp.net', BOB, repository, logger)
		await decrypt()
		expect(fullMessage.messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
		expect(JSON.stringify(lines)).not.toContain(SAVED)
		expect(JSON.stringify(lines)).not.toContain('9990001')
		expect(lines).toContainEqual(
			expect.objectContaining({
				msg: 'failed to decrypt message',
				err: expect.objectContaining(expected),
				msgId: 'ONE',
				server: 'lid',
				device: 0
			})
		)
	})

	it('does not have the secret of a message', async () => {
		const keys: SignalKeyStore = {
			get: async () => ({}),
			set: async () => {
				throw storeError()
			}
		}

		const { lines, logger } = makeLog()
		const store = new MessageSecretStore(keys, () => 'me@s.whatsapp.net', logger)
		store.remember(
			{ remoteJid: '9990001@lid', id: 'ONE', fromMe: false },
			{
				conversation: 'hello',
				messageContextInfo: { messageSecret: Buffer.alloc(32, 1) }
			}
		)
		await store.flush()
		store.close()
		expect(JSON.stringify(lines)).not.toContain(SAVED)
		expect(lines).toMatchObject([{ msg: 'failed to store message secrets', err: expected, count: 1 }])
	})

	it('has only what the error says when message secrets could not be deleted', async () => {
		const keys: SignalKeyStore = {
			get: async (_, ids) =>
				Object.fromEntries(ids.map(id => [id, { secret: Buffer.alloc(32, 1), expiresAtS: 1 }])) as never,
			set: async () => {
				throw storeError()
			}
		}
		const { lines, logger } = makeLog()
		const store = new MessageSecretStore(keys, () => 'me@s.whatsapp.net', logger)
		const key = { remoteJid: ALICE, id: 'ONE', fromMe: false }
		// it is expired
		expect(await store.get(key)).toBeUndefined()
		await store.forget([key])
		await store.flush()
		store.close()
		expect(JSON.stringify(lines)).not.toContain(SAVED)
		expect(lines.filter(({ err }) => err)).toMatchObject([
			{ msg: 'failed to delete expired message secrets', err: expected },
			{ msg: 'failed to delete message secrets', err: expected },
			{ msg: 'failed to retry message secret deletes', err: expected }
		])
	})

	it('does not have the secret of a message that could be read but not cached', async () => {
		const stored: SignalKeyStore = {
			get: async (_, ids) =>
				Object.fromEntries(ids.map(id => [id, { secret: Buffer.alloc(32, 1), timestampS: 1 }])) as never,
			set: async () => {},
			listIds: async function* () {
				yield '9990001@lid_ONE' as never
			}
		}
		const cache: CacheStore = {
			get: () => undefined,
			set: () => {
				throw storeError()
			},
			del: () => {},
			flushAll: () => {}
		}
		const { lines, logger } = makeLog()
		const store = new MessageSecretStore(
			makeCacheableSignalKeyStore(stored, logger, cache),
			() => 'me@s.whatsapp.net',
			logger
		)
		expect(await store.get({ remoteJid: ALICE, id: 'ONE', fromMe: false })).toBeUndefined()
		await store.forgetChat(ALICE, 2)
		store.close()
		expect(JSON.stringify(lines)).not.toContain(SAVED)
		expect(lines.filter(({ err }) => err)).toMatchObject([
			{ msg: 'failed to read stored message secret', err: expected },
			{ msg: 'failed to delete message secrets of chats', err: expected }
		])
	})

	it('does not have them when work without a caller failed', async () => {
		const { lines, logger } = makeLog()
		runDetached(() => Promise.reject(storeError()), logger, { op: 'upload' })
		await new Promise(resolve => setTimeout(resolve))
		expect(JSON.stringify(lines)).not.toContain(SAVED)
		expect(lines).toMatchObject([{ msg: 'runDetached: detached work rejected', op: 'upload', err: expected }])
	})
})
