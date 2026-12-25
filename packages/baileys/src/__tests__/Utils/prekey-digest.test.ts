import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import P from 'pino'
import { INITIAL_PREKEY_COUNT } from '../../Defaults'
import type { AuthenticationCreds, BaileysEventEmitter, KeyPair, SignalKeyStore } from '../../Types'
import { Curve, encodeBigEndian, initAuthCreds, xmppSignedPreKey } from '../../Utils'
import { makePreKeyDigestCheck } from '../../Utils/prekey-digest'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const HOUR = 60 * 60
const IDS = [1, 2, 3]

const setup = () => {
	const creds: AuthenticationCreds = initAuthCreds()
	const preKeys: Record<string, KeyPair> = Object.fromEntries(IDS.map(id => [id, Curve.generateKeyPair()]))
	const get = jest.fn(async (_type: string, ids: string[]) =>
		Object.fromEntries(ids.flatMap(id => (preKeys[id] ? [[id, preKeys[id]]] : [])))
	)
	const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
	const uploadPreKeys = jest.fn<(count: number) => Promise<void>>().mockResolvedValue()
	const emit = jest.fn((_event: string, update: Partial<AuthenticationCreds>) => {
		Object.assign(creds, update)
		return true
	})
	const connection: { id: number | undefined } = { id: 1 }
	const make = () =>
		makePreKeyDigestCheck({
			creds,
			keys: { get: get as unknown as SignalKeyStore['get'] },
			ev: { emit: emit as unknown as BaileysEventEmitter['emit'] },
			logger: P({ level: 'silent' }),
			query,
			uploadPreKeys,
			getConnection: () => connection.id
		})

	/** what the server says when it holds exactly the local keys, listed in the order of `ids` */
	const digest = (ids = IDS, hashIds = ids): BinaryNode => {
		const hash = createHash('sha1')
			.update(creds.signedIdentityKey.public)
			.update(creds.signedPreKey.keyPair.public)
			.update(creds.signedPreKey.signature)
		for (const id of hashIds) hash.update(preKeys[id]!.public)
		return {
			tag: 'digest',
			attrs: {},
			content: [
				{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
				{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
				{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
				xmppSignedPreKey(creds.signedPreKey),
				{ tag: 'list', attrs: {}, content: ids.map(id => ({ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) })) },
				{ tag: 'hash', attrs: {}, content: hash.digest() }
			]
		}
	}

	const replace = (node: BinaryNode, tag: string, content: BinaryNode['content']): BinaryNode => ({
		...node,
		content: (node.content as BinaryNode[]).map(child => (child.tag === tag ? { ...child, content } : child))
	})
	const answer = (node?: BinaryNode) =>
		query.mockResolvedValueOnce({ tag: 'iq', attrs: {}, content: node ? [node] : [] })
	/** the server answers both queries of a check with a hash of other keys */
	const answerMismatch = () => {
		for (let i = 0; i < 2; i++) answer(replace(digest(), 'hash', Buffer.alloc(20)))
	}

	return { creds, preKeys, connection, get, query, uploadPreKeys, make, digest, replace, answer, answerMismatch }
}

describe('pre-key digest check', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it('asks for the digest and uploads nothing when the keys match', async () => {
		const { make, answer, digest, query, uploadPreKeys, creds } = setup()
		answer(digest())

		await make()()

		expect(query.mock.calls).toEqual([
			[
				{
					tag: 'iq',
					attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' },
					content: [{ tag: 'digest', attrs: {} }]
				}
			]
		])
		expect(uploadPreKeys).not.toHaveBeenCalled()
		expect(creds.lastPreKeyRepairTimestamp).toBeUndefined()
	})

	it.each([
		['the order of the list', [3, 1, 2], [3, 1, 2]],
		['the order of the IDs', [3, 1, 2], [1, 2, 3]]
	])('accepts a hash over %s', async (_, ids, hashIds) => {
		const { make, answer, digest, uploadPreKeys } = setup()
		answer(digest(ids, hashIds))

		await make()()

		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it('finds a key that was lost after an earlier match', async () => {
		const { make, answer, digest, preKeys, uploadPreKeys } = setup()
		const check = make()
		const node = digest()
		answer(node)
		await check()
		expect(uploadPreKeys).not.toHaveBeenCalled()

		delete preKeys[2]
		answer(node)
		answer(node)
		await check()
		expect(uploadPreKeys).toHaveBeenCalledTimes(1)
	})

	it.each(['registration', 'identity', 'skey', 'pre-key', 'hash'])(
		'uploads new keys when the %s differs',
		async part => {
			const { make, answer, digest, replace, uploadPreKeys, preKeys, creds } = setup()
			let node = digest()
			if (part === 'registration') node = replace(node, part, encodeBigEndian(creds.registrationId + 1))
			if (part === 'identity') node = replace(node, part, Curve.generateKeyPair().public)
			if (part === 'skey') {
				node = replace(node, part, xmppSignedPreKey({ ...creds.signedPreKey, keyId: 99 }).content)
			}

			if (part === 'pre-key') delete preKeys[2]
			if (part === 'hash') node = replace(node, part, Buffer.alloc(20))
			answer(node)
			answer(node)

			await make()()

			expect(uploadPreKeys.mock.calls).toEqual([[INITIAL_PREKEY_COUNT]])
		}
	)

	it('uploads once in 6 hours, also after a restart or a failed upload', async () => {
		jest.useFakeTimers({ now: 1_700_000_000_000 })
		const { make, answerMismatch, query, uploadPreKeys } = setup()
		uploadPreKeys.mockRejectedValueOnce(new Error('upload failed'))
		answerMismatch()
		await expect(make()()).rejects.toThrow('upload failed')

		for (let login = 0; login < 20; login++) {
			query.mockReset()
			answerMismatch()
			await make()()
		}

		expect(uploadPreKeys).toHaveBeenCalledTimes(1)

		jest.advanceTimersByTime(6 * HOUR * 1000)
		query.mockReset()
		answerMismatch()
		await make()()
		expect(uploadPreKeys).toHaveBeenCalledTimes(2)
	})

	it('does not wait for a saved time that lies in the future', async () => {
		const { make, answerMismatch, uploadPreKeys, creds } = setup()
		creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000) + 48 * HOUR
		answerMismatch()

		await make()()

		expect(uploadPreKeys).toHaveBeenCalledTimes(1)
	})

	it('uploads keys at once, and once, for a server without this device', async () => {
		const { make, query, uploadPreKeys } = setup()
		query.mockRejectedValue(new Boom('item-not-found', { data: 404 }))
		await make()()
		await make()()

		expect(query).toHaveBeenCalledTimes(2)
		expect(uploadPreKeys).toHaveBeenCalledTimes(1)
	})

	it.each([
		['error 503', new Boom('service unavailable', { data: 503 })],
		['a closed connection', new Boom('Connection Closed', { statusCode: 428 })]
	])('uploads nothing after %s', async (_, err) => {
		const { make, query, uploadPreKeys } = setup()
		query.mockRejectedValueOnce(err)

		await expect(make()()).rejects.toBe(err)
		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it('uploads nothing for a hash that covers post-quantum keys', async () => {
		const { make, answer, digest, replace, uploadPreKeys, creds } = setup()
		const other = replace(digest(), 'registration', encodeBigEndian(creds.registrationId + 1))
		answer(replace(other, 'hash', Buffer.alloc(32)))
		await make()()

		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it.each(['digest', 'registration', 'identity', 'skey', 'list', 'hash'])(
		'uploads nothing for a reply without <%s>',
		async tag => {
			const { make, query, digest, uploadPreKeys } = setup()
			const node = digest()
			const content = (node.content as BinaryNode[]).filter(child => child.tag !== tag)
			query.mockResolvedValue({ tag: 'iq', attrs: {}, content: tag === 'digest' ? [] : [{ ...node, content }] })

			await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })
			expect(uploadPreKeys).not.toHaveBeenCalled()
		}
	)

	it.each(['id', 'value', 'signature'])('uploads nothing for a signed key without <%s>', async tag => {
		const { make, query, digest, replace, uploadPreKeys, creds } = setup()
		const skey = (xmppSignedPreKey(creds.signedPreKey).content as BinaryNode[]).filter(child => child.tag !== tag)
		query.mockResolvedValue({ tag: 'iq', attrs: {}, content: [replace(digest(), 'skey', skey)] })

		await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })
		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it('uploads nothing when the second answer matches', async () => {
		const { make, answer, digest, replace, uploadPreKeys } = setup()
		answer(replace(digest(), 'hash', Buffer.alloc(20)))
		answer(digest())
		await make()()

		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it('drops the result after a disconnect, a reconnect or a new signed key', async () => {
		const { make, answerMismatch, connection, creds, get, uploadPreKeys } = setup()
		const changes = [
			() => (connection.id = undefined),
			() => (connection.id = 2),
			() => Object.assign(creds, { signedPreKey: { ...creds.signedPreKey, keyId: 2 } })
		]
		for (const change of changes) {
			connection.id = 1
			answerMismatch()
			get.mockImplementationOnce(async () => {
				change()
				return {}
			})
			await make()()
		}

		expect(uploadPreKeys).not.toHaveBeenCalled()
	})

	it('runs once per connection, and a check that hangs does not stop the next connection', async () => {
		const { make, answer, digest, connection, get, query } = setup()
		const check = make()
		answer(digest())
		get.mockReturnValueOnce(new Promise(() => {}))
		expect(check()).toBe(check())

		connection.id = 2
		answer(digest())
		await check()
		expect(query).toHaveBeenCalledTimes(2)
	})

	it('makes two processes that repair at the same moment use different IDs', async () => {
		const ids = await Promise.all(
			[1, 2].map(async () => {
				const { make, answerMismatch, creds } = setup()
				creds.nextPreKeyId = 813
				answerMismatch()
				await make()()
				expect(creds.firstUnuploadedPreKeyId).toBe(creds.nextPreKeyId)
				return creds.nextPreKeyId
			})
		)

		for (const id of ids) {
			expect(id).toBeGreaterThanOrEqual(813)
			expect(id).toBeLessThan(2 ** 23)
		}

		expect(ids[0]).not.toBe(ids[1])
	})
})
