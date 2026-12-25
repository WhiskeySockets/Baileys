import { afterEach, describe, expect, it, jest } from '@jest/globals'
import * as published from 'libsignal-7.0.1'
import * as current from '../src/index.js'
import {
	addressToString,
	createAddress,
	type EncryptedMessage,
	isSignalError,
	type SignalOptions,
	type StoredSession
} from '../src/index.js'
import { isLegacySessionRecord } from '../src/session-format.js'
import { Party, read, text, v6 } from './helpers.js'

/**
 * Stored sessions across a core update. `published` is libsignal 7.0.1 with the
 * `baileys-core` it was released with, `current` is this checkout. Both work on
 * the same rows, so each message is opened by the old and the new core from an
 * identical store, and rows go back and forth between them.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
type Engine = Pick<typeof current, 'encrypt' | 'decrypt' | 'processPreKeyBundle'>

const engines: Record<'published' | 'current', Engine> = {
	published: published as unknown as Engine,
	current
}
type SessionFormat = NonNullable<SignalOptions['sessionFormat']>
const formats: SessionFormat[] = ['legacy', 'native']

const alice = createAddress('alice', 1)
const bob = createAddress('bob', 2)
const aliceId = addressToString(alice)

/** The same device with its own copy of every row. */
const copyOf = (party: Party): Party => {
	const copy: Party = Object.create(Party.prototype)
	return Object.assign(copy, party, {
		preKeys: new Map(party.preKeys),
		sessions: new Map(structuredClone([...party.sessions])),
		identities: new Map(party.identities),
		senderKeys: new Map(party.senderKeys),
		commits: [],
		locks: []
	})
}

afterEach(() => {
	jest.restoreAllMocks()
})

const varint = (value: number) => {
	const out: number[] = []
	for (; value > 0x7f; value = Math.floor(value / 128)) out.push((value & 0x7f) | 0x80)
	return [...out, value]
}

/** The length-delimited fields of a native `RecordStructure`: 1 is the current session, 2 the closed ones. */
const nativeFields = (row: Uint8Array) => {
	const fields: { field: number; data: Uint8Array }[] = []
	let offset = 0
	const next = () => {
		let value = 0
		for (let shift = 0; ; shift += 7) {
			const byte = row[offset++]!
			value += (byte & 0x7f) * 2 ** shift
			if (byte < 0x80) return value
		}
	}

	while (offset < row.length) {
		const tag = next()
		if ((tag & 7) !== 2) {
			next()
			continue
		}

		const length = next()
		fields.push({ field: tag >> 3, data: row.subarray(offset, offset + length) })
		offset += length
	}

	return fields
}

/** How many sessions a row holds, and the base key of the one it sends with. */
const inspect = (row: StoredSession | undefined) => {
	if (!row) return { sessions: 0, current: undefined }
	if (isLegacySessionRecord(row)) {
		const entries = Object.entries(row._sessions ?? {})
		return { sessions: entries.length, current: entries.find(([, entry]) => entry?.indexInfo?.closed === -1)?.[0] }
	}

	const fields = nativeFields(row)
	const open = fields.find(({ field }) => field === 1)
	// SessionStructure.aliceBaseKey is field 13; 6.x names a session by the same key.
	const baseKey = open && nativeFields(open.data).find(({ field }) => field === 13)?.data
	return { sessions: fields.length, current: baseKey && Buffer.from(baseKey).toString('base64') }
}

/** `kept` stays current, the open session of `moved` joins it as a closed one: what a move from PN to LID stores. */
const mergeRows = (kept: StoredSession, moved: StoredSession): StoredSession => {
	if (isLegacySessionRecord(kept) && isLegacySessionRecord(moved)) {
		const closed = structuredClone(moved._sessions ?? {})
		for (const entry of Object.values(closed)) {
			if (entry?.indexInfo?.closed === -1) entry.indexInfo.closed = Date.now()
		}

		return { ...kept, _sessions: { ...closed, ...kept._sessions } }
	}

	if (isLegacySessionRecord(kept) || isLegacySessionRecord(moved)) throw new Error('rows must share a format')
	const archived = nativeFields(moved).flatMap(({ data }) => [Buffer.from([0x12, ...varint(data.length)]), data])
	return new Uint8Array(Buffer.concat([kept, ...archived]))
}

const open = (
	engine: keyof typeof engines,
	party: Party,
	from: typeof alice,
	message: EncryptedMessage,
	sessionFormat: SessionFormat
) => engines[engine].decrypt(party.store(), from, message, { sessionFormat }).then(read)

const seal = (
	engine: keyof typeof engines,
	party: Party,
	to: typeof alice,
	message: string,
	sessionFormat: SessionFormat
) => engines[engine].encrypt(party.store(), to, text(message), { sessionFormat })

/**
 * Bob's row after Alice started `count` sessions with him, all made by the
 * published core. Each of her sessions wrote two messages that are still on
 * their way: a further prekey message, and one from after Bob's answer.
 */
const manySessions = async (sessionFormat: SessionFormat, count = 4) => {
	const receiver = new Party('bob')
	const late: { name: string; message: EncryptedMessage }[] = []
	const senders: Party[] = []
	const identity = new Party('alice')
	for (let n = 0; n < count; n++) {
		const sender = copyOf(identity)
		senders.push(sender)
		// Only the first three have a one-time pre-key, like a peer that ran out.
		await engines.published.processPreKeyBundle(sender.store(), bob, receiver.bundle(n < 3 ? n + 1 : undefined), {
			sessionFormat
		})
		const opener = await seal('published', sender, bob, `open ${n}`, sessionFormat)
		late.push({ name: `prekey ${n}`, message: await seal('published', sender, bob, `prekey ${n}`, sessionFormat) })
		expect(await open('published', receiver, alice, opener, sessionFormat)).toBe(`open ${n}`)
		const answer = await seal('published', receiver, alice, `answer ${n}`, sessionFormat)
		expect(await open('published', sender, bob, answer, sessionFormat)).toBe(`answer ${n}`)
		late.push({ name: `later ${n}`, message: await seal('published', sender, bob, `later ${n}`, sessionFormat) })
	}

	expect(inspect(receiver.sessions.get(aliceId)).sessions).toBe(count)
	return { receiver, senders, late }
}

/** Bob knows Alice by two addresses and has a session at each. Returns both rows and a late message of each session. */
const twoAddresses = async (sessionFormat: SessionFormat) => {
	const receiver = new Party('bob')
	const identity = new Party('alice')
	const rows: StoredSession[] = []
	const senders: Party[] = []
	const late: EncryptedMessage[] = []
	for (const [n, name] of ['pn', 'lid'].entries()) {
		const sender = copyOf(identity)
		const address = createAddress(name, 1)
		await engines.published.processPreKeyBundle(sender.store(), bob, receiver.bundle(n + 1), { sessionFormat })
		await open('published', receiver, address, await seal('published', sender, bob, name, sessionFormat), sessionFormat)
		await open('published', sender, bob, await seal('published', receiver, address, 'hi', sessionFormat), sessionFormat)
		late.push(await seal('published', sender, bob, `late ${name}`, sessionFormat))
		rows.push(receiver.sessions.get(addressToString(address))!)
		senders.push(sender)
	}

	const separate = copyOf(receiver)
	receiver.sessions.clear()
	receiver.identities.set(aliceId, identity.identity.public)
	receiver.sessions.set(aliceId, mergeRows(rows[1]!, rows[0]!))
	return { receiver, separate, senders, late, lidSession: inspect(rows[1]).current, pnSession: inspect(rows[0]).current }
}

describe.each(formats)('sessions the published core stored as %s rows', sessionFormat => {
	it('opens every late message, and leaves the same session current as before', async () => {
		const { receiver, late } = await manySessions(sessionFormat)
		// Oldest first, newest first, and the messages of all sessions mixed.
		const orders = [late, [...late].reverse(), [...late.filter((_, i) => i % 2), ...late.filter((_, i) => !(i % 2))]]
		for (const order of orders) {
			const before = copyOf(receiver)
			const after = copyOf(receiver)
			for (const { name, message } of order) {
				expect(await open('published', before, alice, message, sessionFormat)).toBe(name)
				expect(await open('current', after, alice, message, sessionFormat)).toBe(name)
				expect(inspect(after.sessions.get(aliceId))).toEqual(inspect(before.sessions.get(aliceId)))
			}

			for (const { message } of order) {
				await expect(open('current', after, alice, message, sessionFormat)).rejects.toMatchObject({
					code: 'DUPLICATE_MESSAGE'
				})
			}
		}
	})

	it('sends with the current session after an update, and the peer opens it', async () => {
		const { receiver, senders } = await manySessions(sessionFormat)
		const { current: before, sessions } = inspect(receiver.sessions.get(aliceId))
		const message = await seal('current', receiver, alice, 'after the update', sessionFormat)
		expect(message.type).toBe('msg')
		expect(await open('published', senders.at(-1)!, bob, message, sessionFormat)).toBe('after the update')
		expect(inspect(receiver.sessions.get(aliceId))).toEqual({ current: before, sessions })
	})

	it('goes back to the published core with every session of the row', async () => {
		const { receiver, senders, late } = await manySessions(sessionFormat)
		// The new core writes the row once for a message it opens and once for one it sends.
		const [first, ...rest] = late
		expect(await open('current', receiver, alice, first!.message, sessionFormat)).toBe(first!.name)
		const sent = await seal('current', receiver, alice, 'from the new core', sessionFormat)
		expect(await open('published', senders[0]!, bob, sent, sessionFormat)).toBe('from the new core')

		for (const { name, message } of rest) {
			expect(await open('published', receiver, alice, message, sessionFormat)).toBe(name)
		}

		const answer = await seal('published', receiver, alice, 'from the published core', sessionFormat)
		expect(await open('published', senders.at(-1)!, bob, answer, sessionFormat)).toBe('from the published core')
	})

	it('opens prekey messages of a session it already has, twice and out of order', async () => {
		const receiver = new Party('bob')
		const sender = new Party('alice')
		await engines.published.processPreKeyBundle(sender.store(), bob, receiver.bundle(1), { sessionFormat })
		const messages: EncryptedMessage[] = []
		for (let n = 0; n < 4; n++) messages.push(await seal('published', sender, bob, `m${n}`, sessionFormat))
		expect(messages.every(({ type }) => type === 'pkmsg')).toBe(true)
		expect(await open('published', receiver, alice, messages[1]!, sessionFormat)).toBe('m1')

		for (const engine of ['published', 'current'] as const) {
			const party = copyOf(receiver)
			for (const n of [3, 0, 2]) {
				expect(await open(engine, party, alice, messages[n]!, sessionFormat)).toBe(`m${n}`)
				party.commits = []
				await expect(open(engine, party, alice, messages[n]!, sessionFormat)).rejects.toMatchObject({
					code: 'DUPLICATE_MESSAGE'
				})
				expect(party.commits).toEqual([])
			}

			expect(inspect(party.sessions.get(aliceId)).sessions).toBe(1)
			// The other one-time pre-keys are still there: no second session was made.
			expect([...party.preKeys.keys()]).toEqual([2, 3])
		}
	})

	it('opens a session at the phone number and one at the LID, each from its own row', async () => {
		const { separate, senders, late } = await twoAddresses(sessionFormat)
		for (const engine of ['published', 'current'] as const) {
			const party = copyOf(separate)
			for (const [n, name] of ['pn', 'lid'].entries()) {
				const address = createAddress(name, 1)
				const before = inspect(party.sessions.get(addressToString(address)))
				expect(before.sessions).toBe(1)
				expect(await open(engine, party, address, late[n]!, sessionFormat)).toBe(`late ${name}`)
				const answer = await seal(engine, party, address, 'answer', sessionFormat)
				expect(await open(engine, copyOf(senders[n]!), bob, answer, sessionFormat)).toBe('answer')
				expect(inspect(party.sessions.get(addressToString(address)))).toEqual(before)
			}
		}
	})

	it('keeps the LID session current after a move, and still opens a late message of the closed PN session', async () => {
		const moved = await twoAddresses(sessionFormat)
		expect(moved.pnSession).not.toBe(moved.lidSession)
		for (const engine of ['published', 'current'] as const) {
			const party = copyOf(moved.receiver)
			const [pn, lid] = moved.senders.map(copyOf)
			const [latePn, lateLid] = moved.late
			expect(inspect(party.sessions.get(aliceId))).toEqual({ sessions: 2, current: moved.lidSession })

			expect(await open(engine, lid!, bob, await seal(engine, party, alice, 'one', sessionFormat), sessionFormat)).toBe(
				'one'
			)
			expect(inspect(party.sessions.get(aliceId)).current).toBe(moved.lidSession)

			// Like WASignalCipher: the session that opened the message becomes the current one, until the peer writes again.
			expect(await open(engine, party, alice, latePn!, sessionFormat)).toBe('late pn')
			expect(inspect(party.sessions.get(aliceId))).toEqual({ sessions: 2, current: moved.pnSession })
			expect(await open(engine, pn!, bob, await seal(engine, party, alice, 'two', sessionFormat), sessionFormat)).toBe(
				'two'
			)

			expect(await open(engine, party, alice, lateLid!, sessionFormat)).toBe('late lid')
			expect(inspect(party.sessions.get(aliceId))).toEqual({ sessions: 2, current: moved.lidSession })
		}
	})
})

describe('6.x rows written by the current core', () => {
	it('open in libsignal 6.0.1 with every closed session', async () => {
		const { receiver, senders, late } = await manySessions('legacy')
		const [first, ...rest] = late
		expect(await open('current', receiver, alice, first!.message, 'legacy')).toBe(first!.name)

		const cipher = (party: Party) =>
			new v6.SessionCipher(party.storage6(), new v6.ProtocolAddress(alice.name, alice.deviceId))
		jest.spyOn(console, 'warn').mockImplementation(() => {})
		for (const { name, message } of rest) {
			// A fresh copy each time: 6.x steps the ratchet of every session it tries, also the ones that do not
			// match, so one search can spoil the other sessions of a row. It does so with its own rows too.
			const party = copyOf(receiver)
			const body = Buffer.from(message.ciphertext)
			const plaintext = await (message.type === 'pkmsg'
				? cipher(party).decryptPreKeyWhisperMessage(body)
				: cipher(party).decryptWhisperMessage(body))
			expect(Buffer.from(plaintext).toString()).toBe(name)
		}

		const { type, body } = await cipher(receiver).encrypt(Buffer.from('from 6.x'))
		expect(type).toBe(1)
		const opened = await Promise.allSettled(
			senders.map(sender => open('current', sender, bob, { type: 'msg', ciphertext: new Uint8Array(body) }, 'legacy'))
		)
		expect(opened.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
	})
})

describe('a prekey message that names a Kyber prekey', () => {
	/** Adds the Kyber prekey id (7) and KEM ciphertext (8) a post-quantum sender puts in the outer message. */
	const withKyber = ({ type, ciphertext }: EncryptedMessage): EncryptedMessage => ({
		type,
		ciphertext: new Uint8Array(
			Buffer.concat([ciphertext, Buffer.from([0x38, 9, 0x42, ...varint(1568)]), Buffer.alloc(1568, 3)])
		)
	})

	it.each(formats)('fails without touching a stored %s row, and the same bundle works without the key', async format => {
		const receiver = new Party('bob')
		const sender = new Party('alice')
		await engines.current.processPreKeyBundle(sender.store(), bob, receiver.bundle(1), { sessionFormat: format })
		const message = await seal('current', sender, bob, 'classic', format)

		const error = await open('current', receiver, alice, withKyber(message), format).then(
			() => undefined,
			(reason: unknown) => reason
		)
		expect(isSignalError(error, 'MISSING_PRE_KEY')).toBe(true)
		expect((error as Error).message).toContain('unknown kyber prekey')
		expect(receiver.commits).toEqual([])
		expect(receiver.preKeys.has(1)).toBe(true)

		// What a retry brings: a session without Kyber.
		expect(await open('current', receiver, alice, message, format)).toBe('classic')
	})

	it.each(formats)('leaves an existing %s session with the sender as it was', async format => {
		const { receiver, senders } = await manySessions(format, 2)
		const other = copyOf(senders[0]!)
		other.sessions.clear()
		await engines.current.processPreKeyBundle(other.store(), bob, receiver.bundle(3), { sessionFormat: format })
		const row = receiver.sessions.get(aliceId)
		receiver.commits = []
		await expect(
			open('current', receiver, alice, withKyber(await seal('current', other, bob, 'pq', format)), format)
		).rejects.toMatchObject({ code: 'MISSING_PRE_KEY' })
		expect(receiver.commits).toEqual([])
		expect(receiver.sessions.get(aliceId)).toBe(row)

		const next = await seal('current', senders.at(-1)!, bob, 'still here', format)
		expect(await open('current', receiver, alice, next, format)).toBe('still here')
	})
})
