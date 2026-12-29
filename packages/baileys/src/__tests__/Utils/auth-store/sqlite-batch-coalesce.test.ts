import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { randomBytes } from 'crypto'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { ALL_DATABASES, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const GROUP = '120363000000000001@g.us'

describe.each(ALL_DATABASES)('SQLite batch coalescing and single-value lookup in %s', (label, makeDatabase) => {
	let db: TestDatabase
	let store: AuthStore

	beforeEach(async () => {
		db = await makeDatabase()
		store = await db.openStore()
	})

	afterEach(async () => {
		await store?.close()
		await db?.drop()
	})

	const openPaired = async (name: string, n: number) => {
		const acc = await store.account(name)
		pair(acc.state.creds, `1555000${n}:1@s.whatsapp.net`, `9000000${n}:1@lid`)
		await acc.saveCreds()
		return acc
	}

	it('coalesces interleaved multi-account writes into one SQLite commit without being broken by disjoint reads', async () => {
		if (label === 'Postgres') return
		const statements: string[] = []
		let recording = false
		const hooked = await db.openWithHook((sql, when) => {
			if (recording && when === 'before') statements.push(sql)
		})
		try {
			const accs = []
			for (let i = 0; i < 6; i++) {
				const acc = await hooked.account(`acc-${i}`)
				pair(acc.state.creds, `1555100${i}:1@s.whatsapp.net`, `9000100${i}:1@lid`)
				await acc.saveCreds()
				accs.push(acc)
			}

			// Interleave writes on even accounts with reads on odd accounts in the same tick
			statements.length = 0
			recording = true
			await Promise.all([
				accs[0]!.state.keys.set({ 'message-secret': { [`${GROUP}_9100@lid_M0`]: { secret: randomBytes(32) } } }),
				accs[1]!.state.keys.get('session', ['9200_1.0']),
				accs[2]!.state.keys.set({ 'message-secret': { [`${GROUP}_9100@lid_M2`]: { secret: randomBytes(32) } } }),
				accs[3]!.state.keys.get('session', ['9200_1.0']),
				accs[4]!.state.keys.set({ 'message-secret': { [`${GROUP}_9100@lid_M4`]: { secret: randomBytes(32) } } }),
				accs[5]!.state.keys.get('session', ['9200_1.0'])
			])
			recording = false

			const commits = statements.filter(s => s === 'COMMIT').length
			expect(commits).toBe(1)
			// Single-ID session reads should use `their_id = ?`, not `json_each`
			const sessionReads = statements.filter(s => s.includes('FROM whatsmeow_sessions'))
			expect(sessionReads.length).toBeGreaterThanOrEqual(3)
			for (const q of sessionReads) expect(q).not.toContain('json_each')

			for (const acc of accs) await acc.close()
		} finally {
			await hooked.close()
		}
	})

	it('preserves strict ordering for same-account set->get, clear->get, cross-account lid-mapping, takeover, and rollback', async () => {
		const accA = await openPaired('ord-a', 1)
		const accB = await openPaired('ord-b', 2)
		const secret1 = randomBytes(32)
		const secret2 = randomBytes(32)
		const id = `${GROUP}_9333@lid_M1`

		// 1. Same-account set -> get sees the new value
		const [, got] = await Promise.all([
			accA.state.keys.set({ 'message-secret': { [id]: { secret: secret1, timestampS: 100 } } }),
			accA.state.keys.get('message-secret', [id])
		])
		expect(got).toEqual({ [id]: { secret: secret1, timestampS: 100 } })

		// 2. Cross-account lid-mapping write -> read sees the new mapping
		const [, gotLid] = await Promise.all([
			accA.state.keys.set({ 'lid-mapping': { '15559990001': '90009990001', '90009990001_reverse': '15559990001' } }),
			accB.state.keys.get('lid-mapping', ['15559990001'])
		])
		expect(gotLid).toEqual({ '15559990001': '90009990001' })

		// 3. Rollback on invalid pre-key leaves previous secret untouched, retry succeeds
		await expect(
			accA.state.keys.set({
				'message-secret': { [id]: { secret: secret2 } },
				'pre-key': { '1': { public: Buffer.alloc(1), private: Buffer.alloc(1) } }
			})
		).rejects.toMatchObject({ message: expect.any(String) })
		expect(await accA.state.keys.get('message-secret', [id])).toEqual({
			[id]: { secret: secret1, timestampS: 100 }
		})
		await accA.state.keys.set({ 'message-secret': { [id]: { secret: secret2 } } })
		expect(await accA.state.keys.get('message-secret', [id])).toEqual({ [id]: { secret: secret2 } })

		// 4. Same-account clear -> get sees empty
		const [, afterClear] = await Promise.all([accA.state.keys.clear!(), accA.state.keys.get('message-secret', [id])])
		expect(afterClear).toEqual({})

		// 5. Second handle takeover invalidates first handle while accB keeps working
		const accA2 = await store.account('ord-a')
		await expect(accA.state.keys.set({ 'message-secret': { [id]: { secret: secret1 } } })).rejects.toThrow()
		await accA2.state.keys.set({ 'message-secret': { [id]: { secret: secret1 } } })
		await accB.state.keys.set({ 'message-secret': { [id]: { secret: secret2 } } })

		await accA2.close()
		await accB.close()

		// 6. Reopen verifies durability
		const reopenA = await store.account('ord-a')
		const reopenB = await store.account('ord-b')
		expect(await reopenA.state.keys.get('message-secret', [id])).toEqual({ [id]: { secret: secret1 } })
		expect(await reopenB.state.keys.get('message-secret', [id])).toEqual({ [id]: { secret: secret2 } })
		await reopenA.close()
		await reopenB.close()
	})

	it('isolates one bad account among 20 on a failed shared commit and fails all on a disk error', async () => {
		if (label === 'Postgres') return
		let failNextCommit = false
		let failAllCommits = false
		const hooked = await db.openWithHook((sql, when) => {
			if (when === 'before' && sql === 'COMMIT') {
				if (failAllCommits) throw new Error('SQLITE_IOERR: disk I/O error')
				if (failNextCommit) {
					failNextCommit = false
					throw new Error('transient shared commit failure')
				}
			}
		})
		try {
			const accs = []
			for (let i = 0; i < 20; i++) {
				const acc = await hooked.account(`iso-${i}`)
				pair(
					acc.state.creds,
					`1555200${String(i).padStart(2, '0')}:1@s.whatsapp.net`,
					`9000200${String(i).padStart(2, '0')}:1@lid`
				)
				await acc.saveCreds()
				accs.push(acc)
			}

			// 1. One bad account (invalid 1-byte identity-key fails CHECK(length(identity)=32)) among 20
			const secrets = accs.map(() => randomBytes(32))
			const results = await Promise.allSettled(
				accs.map((acc, i) =>
					i === 7
						? acc.state.keys.set({
								'message-secret': { [`${GROUP}_9100@lid_BAD7`]: { secret: secrets[i]!, timestampS: 100 } },
								'identity-key': { '9200_1.0': Buffer.alloc(1) }
							})
						: acc.state.keys.set({
								'message-secret': { [`${GROUP}_9100@lid_OK${i}`]: { secret: secrets[i]!, timestampS: 100 } }
							})
				)
			)
			expect(results[7]!.status).toBe('rejected')
			for (let i = 0; i < 20; i++) {
				if (i === 7) continue
				expect(results[i]!.status).toBe('fulfilled')
				expect(await accs[i]!.state.keys.get('message-secret', [`${GROUP}_9100@lid_OK${i}`])).toEqual({
					[`${GROUP}_9100@lid_OK${i}`]: { secret: secrets[i]!, timestampS: 100 }
				})
			}

			expect(await accs[7]!.state.keys.get('message-secret', [`${GROUP}_9100@lid_BAD7`])).toEqual({})

			// 2. Transient shared COMMIT failure with disjoint read in between -> retries each account on its own
			failNextCommit = true
			const sA = randomBytes(32)
			const sC = randomBytes(32)
			const [rA, , rC] = await Promise.allSettled([
				accs[0]!.state.keys.set({
					'message-secret': { [`${GROUP}_9100@lid_RETRY_A`]: { secret: sA, timestampS: 200 } }
				}),
				accs[1]!.state.keys.get('session', ['9200_1.0']),
				accs[2]!.state.keys.set({
					'message-secret': { [`${GROUP}_9100@lid_RETRY_C`]: { secret: sC, timestampS: 200 } }
				})
			])
			expect(rA.status).toBe('fulfilled')
			expect(rC.status).toBe('fulfilled')
			expect(await accs[0]!.state.keys.get('message-secret', [`${GROUP}_9100@lid_RETRY_A`])).toEqual({
				[`${GROUP}_9100@lid_RETRY_A`]: { secret: sA, timestampS: 200 }
			})
			expect(await accs[2]!.state.keys.get('message-secret', [`${GROUP}_9100@lid_RETRY_C`])).toEqual({
				[`${GROUP}_9100@lid_RETRY_C`]: { secret: sC, timestampS: 200 }
			})

			// 3. Permanent disk failure -> all accounts fail, 0 partial writes
			failAllCommits = true
			const diskRes = await Promise.allSettled(
				accs.slice(0, 5).map((acc, i) =>
					acc.state.keys.set({
						'message-secret': { [`${GROUP}_9100@lid_DISK${i}`]: { secret: randomBytes(32), timestampS: 300 } }
					})
				)
			)
			failAllCommits = false
			for (const r of diskRes) expect(r.status).toBe('rejected')
			for (let i = 0; i < 5; i++) {
				expect(await accs[i]!.state.keys.get('message-secret', [`${GROUP}_9100@lid_DISK${i}`])).toEqual({})
			}

			for (const acc of accs) await acc.close()
		} finally {
			await hooked.close()
		}
	})

	it('does not let later disjoint reads overtake or starve an earlier write', async () => {
		if (label === 'Postgres') return
		const accA = await openPaired('starve-a', 81)
		const accB = await openPaired('starve-b', 82)
		const order: string[] = []
		const writeDone = Promise.resolve(
			accA.state.keys.set({
				'message-secret': { [`${GROUP}_9100@lid_ST1`]: { secret: randomBytes(32), timestampS: 1 } }
			})
		).then(() => order.push('write'))
		const reads = Array.from({ length: 50 }, () =>
			Promise.resolve(accB.state.keys.get('session', ['9200_1.0'])).then(() => order.push('read'))
		)
		await Promise.all([writeDone, ...reads])
		expect(order[0]).toBe('write')
		await accA.close()
		await accB.close()
	})

	it('isolates a record that rolls back the whole SQLite transaction', async () => {
		if (db.dialect !== 'sqlite') return
		const a = await openPaired('rollback-a', 31)
		const b = await openPaired('rollback-b', 32)
		await db.query(
			"CREATE TRIGGER refuse BEFORE INSERT ON whatsmeow_message_secrets WHEN NEW.message_id = 'BAD' BEGIN SELECT RAISE(ROLLBACK, 'bad record'); END"
		)
		const id = GROUP + '_9100@lid_GOOD'
		const secret = { secret: randomBytes(32), timestampS: 100 }
		const results = await Promise.allSettled([
			a.state.keys.set({ 'message-secret': { [id]: secret } }),
			b.state.keys.set({ 'message-secret': { [GROUP + '_9100@lid_BAD']: secret } })
		])
		expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
		expect(await a.state.keys.get('message-secret', [id])).toEqual({ [id]: secret })
	})

	it('does not hide an invalid save with a second write after a different account read', async () => {
		if (db.dialect !== 'sqlite') return
		const a = await openPaired('overwrite-a', 33)
		const b = await openPaired('overwrite-b', 34)
		const id = GROUP + '_9100@lid_REJECT'
		const results = await Promise.allSettled([
			a.state.keys.set({
				'message-secret': { [id]: { secret: randomBytes(32), timestampS: 100 } },
				'identity-key': { '9200_1.0': Buffer.alloc(1) }
			}),
			b.state.keys.get('session', ['9200_1.0']),
			a.state.keys.set({ 'identity-key': { '9200_1.0': randomBytes(32) } })
		])
		expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
		expect(await a.state.keys.get('message-secret', [id])).toEqual({})
	})

	it('continues past an individual commit error while isolating a rejected record', async () => {
		if (db.dialect !== 'sqlite') return
		await store.close()
		let fail = false
		store = await db.openWithHook((sql, when) => {
			if (fail && when === 'before' && sql === 'COMMIT') {
				fail = false
				throw new Error('failed one commit')
			}
		})
		const a = await openPaired('mixed-a', 35)
		const b = await openPaired('mixed-b', 36)
		const c = await openPaired('mixed-c', 37)
		const id = GROUP + '_9100@lid_MIXED'
		const value = { secret: randomBytes(32), timestampS: 100 }
		fail = true
		const results = await Promise.allSettled([
			a.state.keys.set({ 'message-secret': { [id]: value } }),
			b.state.keys.set({ 'identity-key': { '9200_1.0': Buffer.alloc(1) } }),
			c.state.keys.set({ 'message-secret': { [id]: value } })
		])
		expect(results.map(result => result.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
		expect(await c.state.keys.get('message-secret', [id])).toEqual({ [id]: value })
	})

	it('matches one-at-a-time execution under randomized multi-account faults, rollbacks, and reads', async () => {
		if (db.dialect !== 'sqlite') return
		// Deterministic PRNG (Mulberry32) so failures are 100% reproducible.
		let seed = 0x51a7e123
		const rand = () => {
			seed = (seed + 0x6d2b79f5) | 0
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296
		}

		const ACCOUNT_COUNT = 10
		const WAVES = 25
		const OPS_PER_WAVE = 12

		type Op =
			| { kind: 'read'; acc: number; key: string }
			| { kind: 'good'; acc: number; key: string; secret: Buffer; ts: number }
			| { kind: 'bad-identity'; acc: number; key: string; secret: Buffer; ts: number; idKey: string }
			| { kind: 'rollback'; acc: number; key: string; secret: Buffer; ts: number }
			| { kind: 'good-identity'; acc: number; idKey: string; keyBytes: Buffer }

		const waves: Op[][] = []
		let seq = 0
		for (let w = 0; w < WAVES; w++) {
			const wave: Op[] = []
			const usedKeys = new Set<string>()
			for (let o = 0; o < OPS_PER_WAVE; o++) {
				const acc = Math.floor(rand() * ACCOUNT_COUNT)
				const r = rand()
				const msgId = `M${w}x${o}x${seq++}`
				if (r < 0.28) {
					const readKey = `${GROUP}_9100@lid_K${Math.floor(rand() * 4)}`
					wave.push({ kind: 'read', acc, key: readKey })
				} else if (r < 0.45) {
					const idKey = `9200_${Math.floor(rand() * 3)}.0`
					// Avoid same-account adjacent overwrite without a read (pre-existing mergeRows behavior).
					const slot = `${acc}:${idKey}`
					if (usedKeys.has(slot)) continue
					usedKeys.add(slot)
					wave.push({
						kind: 'bad-identity',
						acc,
						key: `${GROUP}_9100@lid_${msgId}`,
						secret: Buffer.alloc(32, (seq % 251) + 1),
						ts: 1000 + seq,
						idKey
					})
				} else if (r < 0.62) {
					wave.push({
						kind: 'rollback',
						acc,
						key: `${GROUP}_9100@lid_RB${msgId}`,
						secret: Buffer.alloc(32, (seq % 251) + 1),
						ts: 1000 + seq
					})
				} else if (r < 0.75) {
					const idKey = `9200_${Math.floor(rand() * 3)}.0`
					const slot = `${acc}:${idKey}`
					if (usedKeys.has(slot)) continue
					usedKeys.add(slot)
					wave.push({
						kind: 'good-identity',
						acc,
						idKey,
						keyBytes: Buffer.alloc(32, (seq % 251) + 1)
					})
				} else {
					const key = `${GROUP}_9100@lid_K${Math.floor(rand() * 4)}`
					const slot = `${acc}:sec:${key}`
					if (usedKeys.has(slot)) continue
					usedKeys.add(slot)
					wave.push({
						kind: 'good',
						acc,
						key,
						secret: Buffer.alloc(32, (seq % 251) + 1),
						ts: 1000 + seq
					})
				}
			}

			waves.push(wave)
		}

		const runScenario = async (concurrent: boolean) => {
			const testDb = await makeDatabase()
			try {
				const s = await testDb.openStore()
				await testDb.query(
					"CREATE TRIGGER rb_fuzz BEFORE INSERT ON whatsmeow_message_secrets WHEN NEW.message_id LIKE 'RB%' BEGIN SELECT RAISE(ROLLBACK, 'fuzz rollback'); END"
				)
				const accounts = await Promise.all(
					Array.from({ length: ACCOUNT_COUNT }, async (_, i) => {
						const acc = await s.account(`fuzz-${i}`)
						pair(
							acc.state.creds,
							`1555300${String(i).padStart(2, '0')}:1@s.whatsapp.net`,
							`9000300${String(i).padStart(2, '0')}:1@lid`
						)
						await acc.saveCreds()
						return acc
					})
				)

				const execOp = (op: Op) => {
					const keys = accounts[op.acc]!.state.keys
					if (op.kind === 'read') return keys.get('message-secret', [op.key])
					if (op.kind === 'good' || op.kind === 'rollback') {
						return keys.set({ 'message-secret': { [op.key]: { secret: op.secret, timestampS: op.ts } } })
					}

					if (op.kind === 'bad-identity') {
						return keys.set({
							'message-secret': { [op.key]: { secret: op.secret, timestampS: op.ts } },
							'identity-key': { [op.idKey]: Buffer.alloc(1) }
						})
					}

					return keys.set({ 'identity-key': { [op.idKey]: op.keyBytes } })
				}

				const formatRead = (op: Op, val: unknown): Record<string, string | null> => {
					if (op.kind !== 'read') return {}
					const rec = (val as Record<string, { secret: Buffer; timestampS?: number }>)[op.key]
					return { [op.key]: rec ? `${Buffer.from(rec.secret).toString('hex')}:${rec.timestampS}` : null }
				}

				const runWave = async (wave: Op[]) => {
					if (concurrent) {
						const settled = await Promise.allSettled(wave.map(execOp))
						return {
							statuses: settled.map(r => r.status),
							reads: settled.map((r, idx) => (r.status === 'fulfilled' ? formatRead(wave[idx]!, r.value) : {}))
						}
					}

					const waveStatuses: string[] = []
					const waveReads: Record<string, string | null>[] = []
					for (const op of wave) {
						try {
							const val = await execOp(op)
							waveStatuses.push('fulfilled')
							waveReads.push(formatRead(op, val))
						} catch {
							waveStatuses.push('rejected')
							waveReads.push({})
						}
					}

					return { statuses: waveStatuses, reads: waveReads }
				}

				const statuses: string[][] = []
				const readResults: Record<string, string | null>[][] = []
				for (const wave of waves) {
					const res = await runWave(wave)
					statuses.push(res.statuses)
					readResults.push(res.reads)
				}

				for (const acc of accounts) await acc.close()
				await s.close()

				const secrets = await testDb.query(
					'SELECT our_jid, chat_jid, sender_jid, message_id, hex(key) AS key FROM whatsmeow_message_secrets ORDER BY our_jid, chat_jid, sender_jid, message_id'
				)
				const identities = await testDb.query(
					'SELECT our_jid, their_id, hex(identity) AS identity FROM whatsmeow_identity_keys ORDER BY our_jid, their_id'
				)
				const ownKeys = await testDb.query(
					"SELECT our_jid, type, id, value FROM baileys_sql_keys WHERE type = 'message-secret' ORDER BY our_jid, type, id"
				)
				return { statuses, readResults, secrets, identities, ownKeys }
			} finally {
				await testDb.drop()
			}
		}

		const sequential = await runScenario(false)
		const concurrent = await runScenario(true)
		expect(concurrent.statuses).toEqual(sequential.statuses)
		expect(concurrent.readResults).toEqual(sequential.readResults)
		expect(concurrent.secrets).toEqual(sequential.secrets)
		expect(concurrent.identities).toEqual(sequential.identities)
		expect(concurrent.ownKeys).toEqual(sequential.ownKeys)
	})

	it('isolates faults during recovery across randomized multi-account waves', async () => {
		if (db.dialect !== 'sqlite') return
		await store.close()
		let failNextCommit = false
		store = await db.openWithHook((sql, when) => {
			if (failNextCommit && when === 'before' && sql === 'COMMIT') {
				failNextCommit = false
				throw new Error('injected recovery commit error')
			}
		})
		await db.query(
			"CREATE TRIGGER rb_rec BEFORE INSERT ON whatsmeow_message_secrets WHEN NEW.message_id = 'RBFAIL' BEGIN SELECT RAISE(ROLLBACK, 'trigger rollback'); END"
		)
		const accounts = await Promise.all(Array.from({ length: 10 }, (_, i) => openPaired(`rec-${i}`, 50 + i)))
		const secret = { secret: randomBytes(32), timestampS: 777 }
		// Account 3 has a bad identity, account 6 triggers RAISE(ROLLBACK), and the first individual recovery COMMIT fails.
		failNextCommit = true
		const results = await Promise.allSettled(
			accounts.map((acc, i) => {
				if (i === 3) {
					return acc.state.keys.set({
						'message-secret': { [`${GROUP}_9100@lid_REC${i}`]: secret },
						'identity-key': { '9200_1.0': Buffer.alloc(1) }
					})
				}

				if (i === 6) {
					return acc.state.keys.set({ 'message-secret': { [`${GROUP}_9100@lid_RBFAIL`]: secret } })
				}

				return acc.state.keys.set({ 'message-secret': { [`${GROUP}_9100@lid_REC${i}`]: secret } })
			})
		)
		// Account 0 fails on the injected recovery commit, account 3 on CHECK, account 6 on RAISE(ROLLBACK); all other 7 succeed.
		expect(results.map(r => r.status)).toEqual([
			'rejected',
			'fulfilled',
			'fulfilled',
			'rejected',
			'fulfilled',
			'fulfilled',
			'rejected',
			'fulfilled',
			'fulfilled',
			'fulfilled'
		])
		for (let i = 0; i < accounts.length; i++) {
			const id = i === 6 ? `${GROUP}_9100@lid_RBFAIL` : `${GROUP}_9100@lid_REC${i}`
			const got = await accounts[i]!.state.keys.get('message-secret', [id])
			if (i === 0 || i === 3 || i === 6) expect(got).toEqual({})
			else expect(got).toEqual({ [id]: secret })
		}
	})
})
