import { afterEach, describe, expect, it } from '@jest/globals'
import {
	createAddress,
	createSenderKeyDistribution,
	decrypt,
	encrypt,
	groupDecrypt,
	groupEncrypt,
	processPreKeyBundle,
	processSenderKeyDistribution,
	senderKeyId,
	SignalError,
	type SignalOptions
} from '../src/index.js'
import { Party, read, text } from './helpers.js'

/**
 * Damaged rows and messages of every kind. Each operation has to end, with a
 * SignalError if it fails, and whatever starts a new session has to get past
 * the damage.
 */

const alice = createAddress('alice', 1)
const bob = createAddress('bob', 2)
const group = '123@g.us'
const formats = ['legacy', 'native'] as const

let state = 1
const random = (below: number) => {
	state = (Math.imul(state, 1664525) + 1013904223) >>> 0
	return Math.floor((state / 2 ** 32) * below)
}

const pick = <T>(items: readonly T[]) => items[random(items.length)]!

const damageBytes = (input: Uint8Array): Uint8Array => {
	const bytes = [...input]
	const at = random(bytes.length)
	switch (random(5)) {
		case 0:
			return Uint8Array.from(bytes.slice(0, at))
		case 1:
			bytes[at]! ^= 1 << random(8)
			break
		case 2:
			bytes[at] = pick([0, 1, 127, 128, 255])
			break
		case 3:
			bytes.splice(at, random(40))
			break
		default:
			bytes.splice(at, 0, ...Array.from({ length: 1 + random(12) }, () => random(256)))
	}

	return Uint8Array.from(bytes)
}

type Json = { [key: string]: unknown }
const junk = [-1, -2, 0, 1.5, 2 ** 32, 2 ** 53, null, '', 'x', 'AAAA', true, {}, [], [1], 'A'.repeat(5000)]
const placesIn = (value: unknown): [Json, string][] =>
	value !== null && typeof value === 'object'
		? Object.entries(value).flatMap(([key, child]) => [[value as Json, key] as [Json, string], ...placesIn(child)])
		: []

const damageJson = <T>(row: T): T => {
	const copy = structuredClone(row)
	const [parent, key] = pick(placesIn(copy))
	const value = parent[key]
	const kind = random(4)
	if (kind === 0) delete parent[key]
	else if (kind === 1 && typeof value === 'string' && value) {
		parent[key] = Buffer.from(damageBytes(Buffer.from(value, 'base64'))).toString('base64')
	} else if (kind === 2) {
		delete parent[key]
		parent[pick(['', 'x', 'AAAA', '99999999999', '-1'])] = value
	} else parent[key] = pick(junk)
	return copy
}

const LIMIT_MS = 2000
let timer: NodeJS.Timeout | undefined
afterEach(() => clearTimeout(timer))

/** What came of `work`, or a failed test when it never ends or fails with anything but a SignalError. */
const settled = async (work: Promise<unknown>): Promise<'done' | SignalError> => {
	const late = new Promise<never>((_, reject) => {
		clearTimeout(timer)
		timer = setTimeout(reject, LIMIT_MS, new Error('never settled'))
	})
	try {
		await Promise.race([work, late])
		return 'done'
	} catch (error) {
		if (!(error instanceof SignalError)) throw error
		return error
	}
}

const copyOf = (party: Party): Party => {
	const copy = new Party(party.name)
	Object.assign(copy, {
		identity: party.identity,
		registrationId: party.registrationId,
		signedPreKey: party.signedPreKey
	})
	for (const rows of ['preKeys', 'sessions', 'identities', 'senderKeys'] as const) {
		copy[rows].clear()
		for (const [id, row] of party[rows]) copy[rows].set(id as never, structuredClone(row) as never)
	}

	return copy
}

const talk = async (options: SignalOptions) => {
	const [a, b] = [new Party('alice'), new Party('bob')]
	await processPreKeyBundle(a.store(), bob, b.bundle(1), options)
	await decrypt(b.store(), alice, await encrypt(a.store(), bob, text('hi'), options), options)
	for (let turn = 0; turn < 3; turn++) {
		await encrypt(b.store(), alice, text('skipped'), options)
		await decrypt(a.store(), bob, await encrypt(b.store(), alice, text('b'), options), options)
		await decrypt(b.store(), alice, await encrypt(a.store(), bob, text('a'), options), options)
	}

	const message = await encrypt(b.store(), alice, text('next'), options)
	await processPreKeyBundle(b.store(), alice, a.bundle(2), options)
	return {
		a,
		b,
		message,
		restart: await encrypt(b.store(), alice, text('restart'), options)
	}
}

describe('damaged rows and messages', () => {
	it.each(formats)(
		'always settle and never stop a new %s session',
		async sessionFormat => {
			state = 7
			const options = { sessionFormat }
			const { a, b, message, restart } = await talk(options)
			const id = 'bob.2'
			for (let round = 0; round < 250; round++) {
				const damaged = copyOf(a)
				const row = a.sessions.get(id)!
				damaged.sessions.set(id, row instanceof Uint8Array ? damageBytes(row) : damageJson(row))
				await settled(encrypt(copyOf(damaged).store(), bob, text('x'), options))
				await settled(decrypt(copyOf(damaged).store(), bob, message, options))
				for (const type of ['msg', 'pkmsg'] as const) {
					const { ciphertext } = type === 'msg' ? message : restart
					await settled(decrypt(copyOf(a).store(), bob, { type, ciphertext: damageBytes(ciphertext) }, options))
				}

				const restarted = copyOf(damaged)
				expect(await settled(decrypt(restarted.store(), bob, restart, options))).toBe('done')
				const refetched = copyOf(damaged)
				expect(await settled(processPreKeyBundle(refetched.store(), bob, b.bundle(3), options))).toBe('done')
				expect(await settled(encrypt(refetched.store(), bob, text('x'), options))).toBe('done')
			}

			// Damage to one conversation is no trouble for another.
			expect(read(await decrypt(a.store(), bob, message, options))).toBe('next')
		},
		60_000
	)

	it('replaces a native row it cannot read when a bundle arrives', async () => {
		const options = { sessionFormat: 'native' } as const
		const { a, b } = await talk(options)
		a.sessions.set('bob.2', new Uint8Array([255, 255, 255]))
		await processPreKeyBundle(a.store(), bob, b.bundle(3), options)
		const sent = await encrypt(a.store(), bob, text('again'), options)
		expect(read(await decrypt(b.store(), alice, sent, options))).toBe('again')
	})

	it.each([5, 'text', {}, new Uint8Array([1])])('takes a saved identity of %p for a replaced one', async identity => {
		const { a, b, restart } = await talk({})
		const asked: string[] = []
		a.trust = address => asked.push(address) > 0
		a.identities.set('bob.2', identity as never)
		const refetched = copyOf(a)
		expect(await settled(encrypt(refetched.store(), bob, text('x')))).not.toHaveProperty('message', 'never settled')
		expect(read(await decrypt(a.store(), bob, restart))).toBe('restart')
		expect(asked).toContain('bob.2')
		await processPreKeyBundle(refetched.store(), bob, b.bundle(3))
		expect(refetched.identities.get('bob.2')).toEqual(b.identity.public)
	})

	it.each(formats)(
		'always settle for %s sender keys',
		async senderKeyFormat => {
			state = 11
			const options = { senderKeyFormat }
			const [a, b] = [new Party('alice'), new Party('bob')]
			const distribution = await createSenderKeyDistribution(a.store(), group, alice, options)
			await processSenderKeyDistribution(b.store(), group, alice, distribution, options)
			const sent: Uint8Array[] = []
			for (let i = 0; i < 5; i++)
				sent.push((await groupEncrypt(a.store(), group, alice, text(`${i}`), options)).ciphertext)
			await groupDecrypt(b.store(), group, alice, sent[2]!, options)
			const id = senderKeyId(group, alice)
			for (let round = 0; round < 250; round++) {
				const damaged = copyOf(b)
				const row = b.senderKeys.get(id)!
				const asJson = senderKeyFormat === 'legacy' && round % 2 === 0
				damaged.senderKeys.set(id, asJson ? text(JSON.stringify(damageJson(JSON.parse(read(row))))) : damageBytes(row))
				await settled(groupDecrypt(copyOf(damaged).store(), group, alice, sent[1]!, options))
				await settled(groupDecrypt(copyOf(damaged).store(), group, alice, sent[3]!, options))
				await settled(groupEncrypt(copyOf(damaged).store(), group, alice, text('x'), options))
				await settled(groupDecrypt(copyOf(b).store(), group, alice, damageBytes(sent[3]!), options))
				await settled(processSenderKeyDistribution(copyOf(b).store(), group, alice, damageBytes(distribution), options))
				expect(await settled(processSenderKeyDistribution(damaged.store(), group, alice, distribution, options))).toBe(
					'done'
				)
			}

			expect(read(await groupDecrypt(b.store(), group, alice, sent[3]!, options))).toBe('3')
		},
		60_000
	)

	it('replaces a sender key it cannot read, and only then', async () => {
		const [a, b] = [new Party('alice'), new Party('bob')]
		const id = senderKeyId(group, alice)
		const first = await createSenderKeyDistribution(a.store(), group, alice)
		await processSenderKeyDistribution(b.store(), group, alice, first)
		const row = b.senderKeys.get(id)
		await expect(processSenderKeyDistribution(b.store(), group, alice, text('junk'))).rejects.toThrow()
		expect(b.senderKeys.get(id)).toEqual(row)

		a.senderKeys.set(id, text('{"trunc'))
		b.senderKeys.set(id, text('{"trunc'))
		const second = await groupEncrypt(a.store(), group, alice, text('new key'))
		await processSenderKeyDistribution(b.store(), group, alice, second.senderKeyDistributionMessage)
		expect(read(await groupDecrypt(b.store(), group, alice, second.ciphertext))).toBe('new key')
	})

	it('tells when our own sender key is replaced, before the new one is saved', async () => {
		const a = new Party('alice')
		const id = senderKeyId(group, alice)
		const damaged = text('{"trunc')
		const replaced: boolean[] = []
		const options: SignalOptions = {
			onSenderKeyReplaced: async () => {
				await Promise.resolve()
				replaced.push(a.senderKeys.get(id) === damaged)
			}
		}

		const { senderKeyDistributionMessage } = await groupEncrypt(a.store(), group, alice, text('one'), options)
		await createSenderKeyDistribution(a.store(), group, alice, options)
		await processSenderKeyDistribution(a.store(), group, bob, senderKeyDistributionMessage, options)
		a.senderKeys.set(senderKeyId(group, bob), damaged)
		await processSenderKeyDistribution(a.store(), group, bob, senderKeyDistributionMessage, options)
		expect(replaced).toEqual([])

		a.senderKeys.set(id, damaged)
		await groupEncrypt(a.store(), group, alice, text('two'), options)
		expect(replaced).toEqual([true])
		await groupEncrypt(a.store(), group, alice, text('three'), options)
		expect(replaced).toEqual([true])

		a.senderKeys.set(id, damaged)
		await createSenderKeyDistribution(a.store(), group, alice, options)
		expect(replaced).toEqual([true, true])
	})

	const withoutPrivateKey = (row: Uint8Array) => {
		const states = JSON.parse(read(row))
		states[0].senderSigningKey.private = { 0: 1 }
		return text(JSON.stringify(states))
	}

	it.each([
		['whose private key is damaged', withoutPrivateKey],
		['that a store gives back after plain JSON', (row: Uint8Array) => JSON.parse(JSON.stringify(row))],
		['that a store gives back as an empty text', () => '' as never]
	])('replaces our own sender key %s, and tells', async (_label, damage) => {
		const [a, b] = [new Party('alice'), new Party('bob')]
		const id = senderKeyId(group, alice)
		let replaced = 0
		const options: SignalOptions = {
			onSenderKeyReplaced: () => void replaced++
		}
		await groupEncrypt(a.store(), group, alice, text('one'), options)
		expect(replaced).toBe(0)

		a.senderKeys.set(id, damage(a.senderKeys.get(id)!))
		const sent = await groupEncrypt(a.store(), group, alice, text('two'), options)
		expect(replaced).toBe(1)
		await processSenderKeyDistribution(b.store(), group, alice, sent.senderKeyDistributionMessage)
		expect(read(await groupDecrypt(b.store(), group, alice, sent.ciphertext))).toBe('two')

		const next = await groupEncrypt(a.store(), group, alice, text('three'), options)
		expect(replaced).toBe(1)
		expect(read(await groupDecrypt(b.store(), group, alice, next.ciphertext))).toBe('three')
	})

	it.each([
		['bytes that cannot be read', () => text('{"trunc')],
		['a row that counts as missing', () => ({ 0: 1 }) as never]
	])('replaces %s also when the logger throws', async (_label, damaged) => {
		const [a, b] = [new Party('alice'), new Party('bob')]
		a.senderKeys.set(senderKeyId(group, alice), damaged())
		let warnings = 0
		const warn = () => {
			warnings++
			throw new Error('log is closed')
		}

		const options: SignalOptions = { logger: { warn } }
		const sent = await groupEncrypt(a.store(), group, alice, text('one'), options)
		expect(warnings).toBe(1)
		await processSenderKeyDistribution(b.store(), group, alice, sent.senderKeyDistributionMessage)
		const next = await groupEncrypt(a.store(), group, alice, text('two'), options)
		expect(read(await groupDecrypt(b.store(), group, alice, next.ciphertext))).toBe('two')
	})

	it('keeps the damaged sender key when the caller cannot note that it is replaced', async () => {
		const a = new Party('alice')
		const id = senderKeyId(group, alice)
		const damaged = text('{"trunc')
		a.senderKeys.set(id, damaged)
		const onSenderKeyReplaced = () => Promise.reject(new Error('store is down'))
		await expect(groupEncrypt(a.store(), group, alice, text('one'), { onSenderKeyReplaced })).rejects.toThrow(
			'store is down'
		)
		expect(a.senderKeys.get(id)).toBe(damaged)
	})
})
