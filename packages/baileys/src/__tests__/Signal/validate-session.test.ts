import { describe, expect, it } from '@jest/globals'
import type { LegacySessionRecord } from 'libsignal/session-format'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalAuthState, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import fixture from '../fixtures/legacy-session-rc9.json'

const logger = P({ level: 'silent' })
const { aliceJid } = fixture.jids
const aliceId = '5511900000001.0'

type Entry = { registrationId?: number; currentRatchet: { rootKey: string }; indexInfo: { closed: number } }
type Row = { _sessions: Record<string, Entry>; version: string; registrationId?: number }

// The fixture writes some keys as number arrays, which `BufferJSON.reviver` does not read.
const revive = <T>(value: unknown): T =>
	JSON.parse(JSON.stringify(value), (_, field) =>
		field?.type === 'Buffer' ? Buffer.from(field.data, 'base64') : field
	) as T
const fixtureRow = () => revive<Row>(fixture.bob.store.session[aliceId])
const entryOf = (row: Row) => Object.values(row._sessions)[0]!

const makeParty = () => {
	const data = revive<Record<string, Record<string, unknown>>>(fixture.bob.store)
	const store: SignalKeyStore = {
		get: async (type, ids) =>
			Object.fromEntries(ids.filter(id => data[type]?.[id]).map(id => [id, data[type]![id]])) as {
				[id: string]: SignalDataTypeMap[typeof type]
			},
		set: async (update: SignalDataSet) => {
			for (const [type, bucket] of Object.entries(update)) Object.assign((data[type] ??= {}), bucket)
		}
	}
	const auth: SignalAuthState = {
		creds: revive(fixture.bob.creds),
		keys: addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	}
	const repository = makeLibSignalRepository(auth, logger)
	return { repository, sessions: data.session! }
}

/** Counts reads of a key only a conversion needs. */
const countConversions = (row: Row) => {
	let reads = 0
	const { currentRatchet } = entryOf(row)
	const { rootKey } = currentRatchet
	Object.defineProperty(currentRatchet, 'rootKey', {
		enumerable: true,
		get: () => {
			reads++
			return rootKey
		}
	})
	return () => reads
}

describe('validateSession on 6.x rows', () => {
	it('converts a loaded row once, and again when the store hands out another one', async () => {
		const { repository, sessions } = makeParty()
		const first = fixtureRow()
		const firstReads = countConversions(first)
		sessions[aliceId] = first
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		expect(firstReads()).toBe(1)

		const second = fixtureRow()
		const secondReads = countConversions(second)
		sessions[aliceId] = second
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		expect(secondReads()).toBe(1)
		repository.close?.()
	})

	it('does not convert a row it wrote', async () => {
		const { repository, sessions } = makeParty()
		await repository.encryptMessage({ jid: aliceJid, data: Buffer.from('hello') })
		const reads = countConversions(sessions[aliceId] as Row)
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		expect(reads()).toBe(0)
		repository.close?.()
	})

	it('reports no session for a row that looks open but cannot be imported', async () => {
		const { repository, sessions } = makeParty()
		const row = fixtureRow()
		entryOf(row).currentRatchet.rootKey = 'AAAA'
		sessions[aliceId] = row
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: false, reason: 'no session' })
		}

		sessions[aliceId] = fixtureRow()
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		repository.close?.()
	})

	it('sees a session that closed after the row was checked', async () => {
		const { repository, sessions } = makeParty()
		const row = fixtureRow()
		sessions[aliceId] = row
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		entryOf(row).indexInfo.closed = 1
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: false, reason: 'no session' })
		repository.close?.()
	})

	it('accepts a pre-v1 row and keeps the status row apart', async () => {
		const { repository, sessions } = makeParty()
		const row = fixtureRow()
		row.registrationId = entryOf(row).registrationId
		delete entryOf(row).registrationId
		sessions[aliceId] = row satisfies LegacySessionRecord
		await expect(repository.validateSession(aliceJid)).resolves.toEqual({ exists: true })
		await expect(repository.validateSession(aliceJid, 'status')).resolves.toEqual({
			exists: false,
			reason: 'no session'
		})
		sessions[`${aliceId}_status`] = fixtureRow()
		await expect(repository.validateSession(aliceJid, 'status')).resolves.toEqual({ exists: true })
		repository.close?.()
	})
})
