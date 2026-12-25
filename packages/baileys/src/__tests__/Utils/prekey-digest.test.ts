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
	const make = () =>
		makePreKeyDigestCheck({
			creds,
			keys: { get: get as unknown as SignalKeyStore['get'] },
			ev: { emit: emit as unknown as BaileysEventEmitter['emit'] },
			logger: P({ level: 'silent' }),
			query,
			uploadPreKeys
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

	return { creds, preKeys, get, query, uploadPreKeys, make, digest, replace, answer }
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

	it('reads the keys again only after the hash changed', async () => {
		const { make, answer, digest, get } = setup()
		const check = make()
		for (const ids of [IDS, IDS, [2, 3]]) {
			answer(digest(ids))
			await check()
		}

		expect(get.mock.calls).toEqual([
			['pre-key', ['1', '2', '3']],
			['pre-key', ['2', '3']]
		])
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

			await make()()

			expect(uploadPreKeys.mock.calls).toEqual([[INITIAL_PREKEY_COUNT]])
		}
	)

	it('uploads once in 6 hours, also after a restart or a failed upload', async () => {
		jest.useFakeTimers({ now: 1_700_000_000_000 })
		const { make, answer, digest, replace, uploadPreKeys } = setup()
		const mismatch = replace(digest(), 'hash', Buffer.alloc(20))
		uploadPreKeys.mockRejectedValueOnce(new Error('upload failed'))
		answer(mismatch)
		await expect(make()()).rejects.toThrow('upload failed')

		for (let login = 0; login < 20; login++) {
			answer(mismatch)
			await make()()
		}

		expect(uploadPreKeys).toHaveBeenCalledTimes(1)

		jest.advanceTimersByTime(6 * HOUR * 1000)
		answer(mismatch)
		await make()()
		expect(uploadPreKeys).toHaveBeenCalledTimes(2)
	})

	it('does not wait for a saved time that lies in the future', async () => {
		const { make, answer, digest, replace, uploadPreKeys, creds } = setup()
		creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000) + 48 * HOUR
		answer(replace(digest(), 'hash', Buffer.alloc(20)))

		await make()()

		expect(uploadPreKeys).toHaveBeenCalledTimes(1)
	})

	it('limits the upload for a server without keys too', async () => {
		const { make, answer, query, uploadPreKeys } = setup()
		answer()
		await expect(make()()).rejects.toThrow('no digest node')
		query.mockRejectedValueOnce(new Boom('item-not-found', { data: 404 }))
		await expect(make()()).rejects.toThrow('item-not-found')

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

	it('uploads nothing for a hash it cannot check or a malformed answer', async () => {
		const { make, answer, digest, replace, uploadPreKeys } = setup()
		answer(replace(digest(), 'hash', Buffer.alloc(32)))
		await make()()
		answer(replace(digest(), 'registration', Buffer.alloc(1)))
		await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })

		expect(uploadPreKeys).not.toHaveBeenCalled()
	})
})
