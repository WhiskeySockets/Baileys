import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import P from 'pino'
import type { AuthenticationCreds, KeyPair, SignalKeyStore } from '../../Types'
import { Curve, encodeBigEndian, initAuthCreds, xmppSignedPreKey } from '../../Utils'
import { getPreKeyUploadWait, makePreKeyDigestCheck, reserveRepairPreKeyIds } from '../../Utils/prekey-digest'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const HOUR = 60 * 60
/** more than the few that make the check upload new ones */
const IDS = [1, 2, 3, 4, 5, 6]

const setup = () => {
	const creds: AuthenticationCreds = initAuthCreds()
	const preKeys: Record<string, KeyPair> = Object.fromEntries(IDS.map(id => [id, Curve.generateKeyPair()]))
	const get = jest.fn(async (_type: string, ids: string[]) =>
		Object.fromEntries(ids.flatMap(id => (preKeys[id] ? [[id, preKeys[id]]] : [])))
	)
	const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
	/** uploads right away, as the socket does while no other upload runs */
	const repairPreKeys = jest.fn(async (isStillNeeded: () => boolean) => {
		if (isStillNeeded()) creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000)
	})
	const refillPreKeys = jest.fn(async () => {})
	const connection: { id: number | undefined } = { id: 1 }
	const make = () =>
		makePreKeyDigestCheck({
			creds,
			keys: { get: get as unknown as SignalKeyStore['get'] },
			logger: P({ level: 'silent' }),
			query,
			repairPreKeys,
			refillPreKeys,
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

	return {
		creds,
		preKeys,
		connection,
		get,
		query,
		repairPreKeys,
		refillPreKeys,
		make,
		digest,
		replace,
		answer,
		answerMismatch
	}
}

describe('pre-key digest check', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it('asks for the digest and uploads nothing when the keys match', async () => {
		const { make, answer, digest, query, repairPreKeys, creds } = setup()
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
		expect(repairPreKeys).not.toHaveBeenCalled()
		expect(creds.lastPreKeyRepairTimestamp).toBeUndefined()
	})

	it.each([
		['the order of the list', [3, 1, 2, 6, 5, 4], [3, 1, 2, 6, 5, 4]],
		['the order of the IDs', [3, 1, 2, 6, 5, 4], IDS]
	])('accepts a hash over %s', async (_, ids, hashIds) => {
		const { make, answer, digest, repairPreKeys } = setup()
		answer(digest(ids, hashIds))

		await make()()

		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it.each([
		['none', [], 1],
		['5', IDS.slice(0, 5), 1],
		['6', IDS, 0]
	])('uploads more keys if the server has %s left', async (_, ids, uploads) => {
		const { make, answer, digest, repairPreKeys, refillPreKeys } = setup()
		answer(digest(ids))

		await make()()

		expect(refillPreKeys).toHaveBeenCalledTimes(uploads)
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it('uploads nothing for a connection that has ended, however few keys are left', async () => {
		const { make, answer, digest, refillPreKeys, connection } = setup()
		answer(digest([]))

		const done = make()()
		connection.id = undefined
		await done

		expect(refillPreKeys).not.toHaveBeenCalled()
	})

	it('asks for the number of keys if the second comparison fails', async () => {
		const { make, answer, digest, query, replace, repairPreKeys, refillPreKeys } = setup()
		answer(replace(digest(), 'hash', Buffer.alloc(20)))
		query.mockRejectedValueOnce(new Boom('no', { data: 503 }))

		await expect(make()()).rejects.toMatchObject({ data: 503 })

		expect(refillPreKeys).toHaveBeenCalledTimes(1)
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it('finds a key that was lost after an earlier match', async () => {
		const { make, answer, digest, preKeys, repairPreKeys } = setup()
		const check = make()
		const node = digest()
		answer(node)
		await check()
		expect(repairPreKeys).not.toHaveBeenCalled()

		delete preKeys[2]
		answer(node)
		answer(node)
		await check()
		expect(repairPreKeys).toHaveBeenCalledTimes(1)
	})

	it.each(['registration', 'identity', 'skey', 'pre-key', 'hash'])(
		'uploads new keys when the %s differs',
		async part => {
			const { make, answer, digest, replace, repairPreKeys, preKeys, creds } = setup()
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

			expect(repairPreKeys).toHaveBeenCalledTimes(1)
		}
	)

	it('uploads once in 6 hours, also after a restart, but tries again after a failed upload', async () => {
		jest.useFakeTimers({ now: 1_700_000_000_000 })
		const { make, answerMismatch, query, repairPreKeys } = setup()
		repairPreKeys.mockRejectedValueOnce(new Error('upload failed'))
		answerMismatch()
		await expect(make()()).rejects.toThrow('upload failed')
		repairPreKeys.mockClear()

		for (let login = 0; login < 20; login++) {
			query.mockReset()
			answerMismatch()
			await make()()
		}

		expect(repairPreKeys).toHaveBeenCalledTimes(1)

		jest.advanceTimersByTime(6 * HOUR * 1000)
		query.mockReset()
		answerMismatch()
		await make()()
		expect(repairPreKeys).toHaveBeenCalledTimes(2)
	})

	it('does not wait for a saved time that lies in the future', async () => {
		const { make, answerMismatch, repairPreKeys, creds } = setup()
		creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000) + 48 * HOUR
		answerMismatch()

		await make()()

		expect(repairPreKeys).toHaveBeenCalledTimes(1)
	})

	it('uploads keys at once, and once, for a server without this device', async () => {
		const { make, query, repairPreKeys } = setup()
		query.mockRejectedValue(new Boom('item-not-found', { data: 404 }))
		await make()()
		await make()()

		expect(query).toHaveBeenCalledTimes(2)
		expect(repairPreKeys).toHaveBeenCalledTimes(1)
	})

	it.each([
		['error 503', new Boom('service unavailable', { data: 503 })],
		['a closed connection', new Boom('Connection Closed', { statusCode: 428 })]
	])('uploads nothing after %s', async (_, err) => {
		const { make, query, repairPreKeys } = setup()
		query.mockRejectedValueOnce(err)

		await expect(make()()).rejects.toBe(err)
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it('uploads nothing for a hash that covers post-quantum keys', async () => {
		const { make, answer, digest, replace, repairPreKeys, creds } = setup()
		const other = replace(digest(), 'registration', encodeBigEndian(creds.registrationId + 1))
		answer(replace(other, 'hash', Buffer.alloc(32)))
		await make()()

		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it.each(['digest', 'registration', 'identity', 'skey', 'list', 'hash'])(
		'uploads nothing for a reply without <%s>',
		async tag => {
			const { make, query, digest, repairPreKeys } = setup()
			const node = digest()
			const content = (node.content as BinaryNode[]).filter(child => child.tag !== tag)
			query.mockResolvedValue({ tag: 'iq', attrs: {}, content: tag === 'digest' ? [] : [{ ...node, content }] })

			await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })
			expect(repairPreKeys).not.toHaveBeenCalled()
		}
	)

	it('uploads nothing for a list that is not a list', async () => {
		const { make, answer, digest, replace, repairPreKeys } = setup()
		answer(replace(digest([]), 'list', Buffer.from([0, 0, 1])))

		await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it.each([[[]], [undefined]])('accepts an empty list (%j)', async content => {
		const { make, answer, digest, replace, query, repairPreKeys } = setup()
		answer(replace(digest([]), 'list', content))

		await make()()
		expect(query).toHaveBeenCalledTimes(1)
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it.each(['id', 'value', 'signature'])('uploads nothing for a signed key without <%s>', async tag => {
		const { make, query, digest, replace, repairPreKeys, creds } = setup()
		const skey = (xmppSignedPreKey(creds.signedPreKey).content as BinaryNode[]).filter(child => child.tag !== tag)
		query.mockResolvedValue({ tag: 'iq', attrs: {}, content: [replace(digest(), 'skey', skey)] })

		await expect(make()()).rejects.toMatchObject({ output: { statusCode: 502 } })
		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it('uploads nothing when the second answer matches', async () => {
		const { make, answer, digest, replace, repairPreKeys } = setup()
		answer(replace(digest(), 'hash', Buffer.alloc(20)))
		answer(digest())
		await make()()

		expect(repairPreKeys).not.toHaveBeenCalled()
	})

	it('drops the result after a disconnect, a reconnect or a new signed key', async () => {
		const { make, answerMismatch, connection, creds, get, repairPreKeys } = setup()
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

		expect(repairPreKeys).not.toHaveBeenCalled()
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

	it('needs no repair any more after a reconnect, or when another one worked in the meantime', async () => {
		const { make, answerMismatch, connection, creds, repairPreKeys } = setup()
		repairPreKeys.mockResolvedValueOnce()
		answerMismatch()
		await make()()

		const [isStillNeeded] = repairPreKeys.mock.calls[0]!
		// also after a try that did not work
		expect(isStillNeeded()).toBe(true)
		connection.id = 2
		expect(isStillNeeded()).toBe(false)
		connection.id = 1
		creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000)
		expect(isStillNeeded()).toBe(false)
	})
})

describe('the IDs of a repair', () => {
	const random = jest.fn<(min: number, max: number) => number>().mockReturnValue(70_000)
	const reserve = (nextPreKeyId: number, firstUnuploadedPreKeyId: number) =>
		reserveRepairPreKeyIds({ ...initAuthCreds(), nextPreKeyId, firstUnuploadedPreKeyId }, 812, random)

	it('start at a random higher ID, so two processes that repair at the same moment differ', () => {
		expect(reserve(813, 813)).toEqual({ nextPreKeyId: 70_000, firstUnuploadedPreKeyId: 70_000 })
		expect(random).toHaveBeenCalledWith(813, 2 ** 23)
	})

	it('stay the same for a whole batch that never arrived', () => {
		expect(reserve(5812, 5000)).toEqual({})
		expect(reserve(5811, 5000).nextPreKeyId).toBe(70_000)
	})
})

describe('the pause after an upload without a confirmation', () => {
	const NOW = 1_800_000_000
	const MINUTE = 60
	const waitAt = (now: number, pendingPreKeyUpload: AuthenticationCreds['pendingPreKeyUpload']) => {
		jest.setSystemTime(now * 1000)
		return getPreKeyUploadWait({ pendingPreKeyUpload })
	}

	beforeEach(() => jest.useFakeTimers())
	afterEach(() => jest.useRealTimers())

	it.each([
		['no upload', undefined, 0],
		['a confirmed upload', false, 0],
		['an upload that was not sent yet', {}, 0],
		['the first upload', { since: NOW, sentAt: NOW }, 10 * MINUTE],
		['an upload four minutes ago', { since: NOW - 4 * MINUTE, sentAt: NOW - 4 * MINUTE }, 6 * MINUTE],
		['an upload ten minutes ago', { since: NOW - 10 * MINUTE, sentAt: NOW - 10 * MINUTE }, 0],
		['uploads for an hour', { since: NOW - HOUR, sentAt: NOW }, 30 * MINUTE],
		['uploads for three days', { since: NOW - 72 * HOUR, sentAt: NOW }, 2 * HOUR],
		['a record without the first time', { sentAt: NOW }, 10 * MINUTE],
		['a first time in the future', { since: NOW + 72 * HOUR, sentAt: NOW }, 10 * MINUTE],
		['a last time just ahead of the clock', { since: NOW, sentAt: NOW + 1 }, 0],
		['a last time far in the future', { since: NOW, sentAt: NOW + 72 * HOUR }, 0]
	] as const)('is right for %s', (_, pending, expected) => {
		expect(waitAt(NOW, pending)).toBe(expected)
	})

	it('allows 19 batches on the first day without any confirmation, then 12 a day', () => {
		const sent: number[] = []
		let pending: { since: number; sentAt: number } | undefined
		for (let now = NOW; now < NOW + 72 * HOUR; now += 10) {
			if (waitAt(now, pending)) continue
			sent.push(now)
			pending = { since: pending?.since ?? now, sentAt: now }
		}

		const days = [0, 1, 2].map(day => sent.filter(at => Math.floor((at - NOW) / (24 * HOUR)) === day).length)
		expect(days).toEqual([19, 12, 12])
	})
})
