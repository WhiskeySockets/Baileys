/**
 * A contact's session moves from the phone number to the LID while another operation on it is running or waiting.
 * Each test holds one store call back, so the order is always the same. `random-schedules` covers the other orders.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { AsyncLocalStorage, AsyncResource } from 'async_hooks'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'

const logger = P({ level: 'silent' })
const pn = '2222222222@s.whatsapp.net'
const lid = '3333333333@lid'
const pnRow = 'session/2222222222.0'
const lidRow = 'session/3333333333_1.0'
const aliceJid = '1111111111@lid'

type Usync = Parameters<typeof makeLibSignalRepository>[2]

const makeParty = ({ listsIds = false, usync }: { listsIds?: boolean; usync?: Usync } = {}) => {
	const rows = new Map<string, any>()
	/** The next save that contains the row waits for `release`, and fails when that gets an error. */
	let held: { row: string; reached: () => void; released: Promise<Error | undefined> } | undefined
	const hooks: { afterRead?: (type: string, ids: string[]) => Promise<void> | void } = {}
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const found = ids.flatMap(id => (rows.has(`${type}/${id}`) ? [[id, rows.get(`${type}/${id}`)]] : []))
			await hooks.afterRead?.(type, ids)
			return Object.fromEntries(found)
		},
		set: async (data: SignalDataSet) => {
			const entries = Object.entries(data).flatMap(([type, records]) =>
				Object.entries(records).map(([id, value]) => [`${type}/${id}`, value] as const)
			)
			if (held && entries.some(([row]) => row === held!.row)) {
				const { reached, released } = held
				held = undefined
				reached()
				const error = await released
				if (error) throw error
			}

			for (const [row, value] of entries) {
				if (value === null) rows.delete(row)
				else rows.set(row, value)
			}
		},
		...(listsIds && {
			async *listIds(type) {
				for (const row of [...rows.keys()]) if (row.startsWith(`${type}/`)) yield row.slice(type.length + 1)
			}
		})
	}
	const holdSave = (row: string) => {
		let reached!: () => void
		let release!: (error?: Error) => void
		const started = new Promise<void>(resolve => (reached = resolve))
		held = { row, reached, released: new Promise(resolve => (release = resolve)) }
		return { started, release }
	}

	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	return { creds, keys, rows, hooks, holdSave, repo: makeLibSignalRepository({ creds, keys }, logger, usync) }
}

/** made before any transaction, so what runs in it belongs to none */
const outside = new AsyncResource('outside')
const runOutside = <T>(work: () => T) => outside.runInAsyncScope(work)

type Party = ReturnType<typeof makeParty>
let preKeyId = 0
const inject = async (from: Party, to: Party, jid: string) => {
	const preKey = Curve.generateKeyPair()
	const keyId = ++preKeyId
	await to.keys.set({ 'pre-key': { [keyId]: preKey } })
	const { registrationId, signedIdentityKey, signedPreKey } = to.creds
	await from.repo.injectE2ESession({
		jid,
		session: {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			preKey: { keyId, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
	})
}

const encrypt = (from: Party, jid: string, text: string) => from.repo.encryptMessage({ jid, data: Buffer.from(text) })
const decrypt = async (at: Party, jid: string, message: Awaited<ReturnType<typeof encrypt>>) =>
	Buffer.from(await at.repo.decryptMessage({ jid, ...message })).toString()

/** Alice and Bob have talked, and Alice knows Bob by his phone number. */
const makePair = async (options?: Parameters<typeof makeParty>[0]) => {
	const alice = makeParty(options)
	const bob = makeParty()
	await inject(alice, bob, pn)
	await decrypt(bob, aliceJid, await encrypt(alice, pn, 'hello'))
	await decrypt(alice, pn, await encrypt(bob, aliceJid, 'hi'))
	return { alice, bob }
}

const saveMapping = (alice: Party) => alice.repo.lidMapping.storeLIDPNMappings([{ pn, lid }])

const expectOneWorkingSession = async (alice: Party, bob: Party) => {
	expect(alice.rows.has(pnRow)).toBe(false)
	expect(alice.rows.has(lidRow)).toBe(true)
	for (const jid of [pn, lid]) {
		expect(await decrypt(bob, aliceJid, await encrypt(alice, jid, `to ${jid}`))).toBe(`to ${jid}`)
		expect(await decrypt(alice, jid, await encrypt(bob, aliceJid, `from ${jid}`))).toBe(`from ${jid}`)
	}
}

describe('a session that moves to its LID while it is used', () => {
	it('gets a new session that waited for the move', async () => {
		const { alice, bob } = await makePair()
		const late = await encrypt(bob, aliceJid, 'sent before the new session')
		const save = alice.holdSave(lidRow)
		const move = alice.repo.migrateSession(pn, lid)
		await save.started
		// waits for the phone number's row, which is gone when it gets it
		const injected = inject(alice, bob, pn)
		await new Promise(resolve => setImmediate(resolve))
		save.release()
		await Promise.all([move, injected])
		await saveMapping(alice)

		expect(await decrypt(bob, aliceJid, await encrypt(alice, lid, 'on the new session'))).toBe('on the new session')
		expect(await decrypt(alice, lid, await encrypt(bob, aliceJid, 'answer'))).toBe('answer')
		expect(await decrypt(alice, lid, late)).toBe('sent before the new session')
		await expectOneWorkingSession(alice, bob)
	})

	it('is found by its phone number between the move and the saved mapping', async () => {
		const { alice, bob } = await makePair()
		await alice.repo.migrateSession(pn, lid)
		expect(await alice.repo.validateSession(pn)).toEqual({ exists: true })
		expect(await decrypt(bob, aliceJid, await encrypt(alice, pn, 'in between'))).toBe('in between')
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it("is not used by a phone number that never had the pair saved, once the LID is someone else's", async () => {
		const { alice, bob } = await makePair()
		await alice.repo.migrateSession(pn, lid)
		const taken = [{ pn: '6666666666@s.whatsapp.net', lid }]
		const undone = alice.keys.transaction(async () => {
			await alice.repo.lidMapping.storeLIDPNMappings(taken)
			expect(alice.repo.lidMapping.peekLIDUser('2222222222')).toBeUndefined()
			throw new Error('undone')
		}, 'app')
		await expect(undone).rejects.toThrow('undone')
		expect(await decrypt(bob, aliceJid, await encrypt(alice, pn, 'still there'))).toBe('still there')

		await alice.repo.lidMapping.storeLIDPNMappings(taken)
		await expect(encrypt(alice, pn, 'for the one who lost it')).rejects.toThrow()

		// and gets it back with its pair
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('moves with what an operation that came first did to it', async () => {
		const { alice, bob } = await makePair()
		const save = alice.holdSave(pnRow)
		const sent = encrypt(alice, pn, 'one')
		await save.started
		const moved = alice.repo.migrateSession(pn, lid).then(() => saveMapping(alice))
		const next = encrypt(alice, pn, 'two')
		save.release()
		await moved
		expect(await decrypt(bob, aliceJid, await sent)).toBe('one')
		expect(await decrypt(bob, aliceJid, await next)).toBe('two')
		await expectOneWorkingSession(alice, bob)
	})

	it('stays at the phone number when the move could not be saved', async () => {
		const { alice, bob } = await makePair()
		const save = alice.holdSave(lidRow)
		const move = alice.repo.migrateSession(pn, lid)
		await save.started
		const sent = encrypt(alice, pn, 'after the failure')
		save.release(new Error('store is down'))
		await expect(move).rejects.toThrow('store is down')
		expect(await decrypt(bob, aliceJid, await sent)).toBe('after the failure')
		expect(alice.rows.has(pnRow)).toBe(true)
		expect(alice.rows.has(lidRow)).toBe(false)

		await alice.repo.migrateSession(pn, lid)
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('is deleted at the LID when the deletion waited for the move', async () => {
		const { alice } = await makePair()
		const save = alice.holdSave(lidRow)
		const move = alice.repo.migrateSession(pn, lid)
		await save.started
		const deleted = alice.repo.deleteSession([pn])
		save.release()
		await Promise.all([move, deleted])
		expect(alice.rows.has(pnRow)).toBe(false)
		expect(alice.rows.has(lidRow)).toBe(false)
	})

	it('opens what is on its way when the LID already has a session of its own', async () => {
		const { alice, bob } = await makePair()
		const late = await encrypt(bob, aliceJid, 'on the old session')
		await inject(alice, bob, lid)
		expect(await alice.repo.migrateSession(pn, lid)).toEqual({ migrated: 0, skipped: 1, total: 1 })
		await saveMapping(alice)
		expect(await decrypt(alice, lid, late)).toBe('on the old session')
		await expectOneWorkingSession(alice, bob)
	})

	it('keeps working when both addresses have gone through many sessions', async () => {
		const { alice, bob } = await makePair()
		for (let i = 0; i < 45; i++) {
			await inject(alice, bob, pn)
			await inject(alice, bob, lid)
		}

		const late = await encrypt(bob, aliceJid, 'on the first session')
		await alice.repo.migrateSession(pn, lid)
		await saveMapping(alice)
		expect(await decrypt(bob, aliceJid, await encrypt(alice, lid, 'after the move'))).toBe('after the move')
		expect(await decrypt(alice, lid, await encrypt(bob, aliceJid, 'answer'))).toBe('answer')
		// far older than what a row keeps, so this may be gone, but it must not break the rest
		await decrypt(alice, lid, late).catch(() => {})
		expect(await decrypt(bob, aliceJid, await encrypt(alice, pn, 'still fine'))).toBe('still fine')
	})

	it('leaves a session behind that cannot be read, rather than breaking the one at the LID', async () => {
		const { alice, bob } = await makePair()
		await inject(alice, bob, lid)
		const [entry] = Object.values<any>(alice.rows.get(pnRow)._sessions)
		entry.currentRatchet.rootKey = 'AA=='
		const before = alice.rows.get(lidRow)
		await alice.repo.migrateSession(pn, lid)
		await saveMapping(alice)
		expect(alice.rows.get(lidRow)).toBe(before)
		expect(await decrypt(bob, aliceJid, await encrypt(alice, lid, 'fine'))).toBe('fine')
	})

	it('does not add a session with another identity key to the one at the LID', async () => {
		const { alice, bob } = await makePair()
		const other = makeParty()
		await inject(alice, other, lid)
		const before = alice.rows.get(lidRow)
		await alice.repo.migrateSession(pn, lid)
		expect(alice.rows.get(lidRow)).toBe(before)
		await saveMapping(alice)
		await expect(decrypt(alice, lid, await encrypt(bob, aliceJid, 'not the contact at the LID'))).rejects.toThrow()
	})

	it.each(['phone number', 'LID'])(
		'goes on with the copy at the %s when a move was saved in part and that one was used',
		async used => {
			const { alice, bob } = await makePair()
			const copy = structuredClone(alice.rows.get(pnRow))
			for (let i = 0; i < 3; i++) await decrypt(bob, aliceJid, await encrypt(alice, pn, `after the copy ${i}`))
			// also with a new key of each side, and more messages on it
			await decrypt(alice, pn, await encrypt(bob, aliceJid, 'answer'))
			const sent = await encrypt(alice, pn, 'on the new key')
			const late = await encrypt(bob, aliceJid, 'late')
			if (used === 'LID') alice.rows.set(lidRow, alice.rows.get(pnRow)).set(pnRow, copy)
			else alice.rows.set(lidRow, copy)

			await alice.repo.migrateSession(pn, lid)
			await saveMapping(alice)
			// a counter that is used again can't be opened
			expect(await decrypt(bob, aliceJid, sent)).toBe('on the new key')
			expect(await decrypt(alice, lid, late)).toBe('late')
			await expectOneWorkingSession(alice, bob)
		}
	)

	it('does not open a late message again with the copy of a move that was saved in part', async () => {
		const { alice, bob } = await makePair()
		const late = await encrypt(bob, aliceJid, 'late')
		await decrypt(alice, pn, await encrypt(bob, aliceJid, 'first'))
		alice.rows.set(lidRow, structuredClone(alice.rows.get(pnRow)))
		expect(await decrypt(alice, pn, late)).toBe('late')
		await saveMapping(alice)
		await expect(decrypt(alice, lid, late)).rejects.toThrow()
		await expectOneWorkingSession(alice, bob)
	})

	it('keeps the closed sessions of the LID', async () => {
		const { alice, bob } = await makePair()
		await inject(alice, bob, lid)
		await decrypt(bob, aliceJid, await encrypt(alice, lid, 'to the LID'))
		const late = await encrypt(bob, aliceJid, 'on the session of the LID')
		for (const entry of Object.values<any>(alice.rows.get(lidRow)._sessions)) entry.indexInfo.closed = 1
		expect(await alice.repo.migrateSession(pn, lid)).toEqual({ migrated: 1, skipped: 0, total: 1 })
		await saveMapping(alice)
		expect(await decrypt(alice, lid, late)).toBe('on the session of the LID')
		await expectOneWorkingSession(alice, bob)
	})

	it('does not leave a working session behind for one at the LID that cannot be read', async () => {
		const { alice, bob } = await makePair()
		await inject(alice, bob, lid)
		const [entry] = Object.values<any>(alice.rows.get(lidRow)._sessions)
		entry.currentRatchet.rootKey = 'AA=='
		await alice.repo.migrateSession(pn, lid)
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it.each(['none', 'an old one'])('takes the identity key along when the LID has %s', async before => {
		const { alice, bob } = await makePair()
		const identity = generateSignalPubKey(bob.creds.signedIdentityKey.public)
		const status = 'session/2222222222.0_status'
		alice.rows.set(status, alice.rows.get(pnRow))
		if (before !== 'none')
			alice.rows.set('identity-key/3333333333_1.0', generateSignalPubKey(makeParty().creds.signedIdentityKey.public))
		await alice.repo.migrateSession(pn, lid)
		await saveMapping(alice)
		expect(Buffer.from(alice.rows.get('identity-key/3333333333_1.0'))).toEqual(Buffer.from(identity))

		// the same key is no change, so both sessions stay
		await encrypt(alice, lid, 'same key')
		expect(alice.rows.has(`${lidRow}_status`)).toBe(true)
		// a new one is, and the other session goes with the old key
		await inject(alice, makeParty(), lid)
		expect(alice.rows.has(`${lidRow}_status`)).toBe(false)
	})

	it.each([true, false])(
		'stays at the phone number when a transaction around the move fails (pair saved in it: %s)',
		async saves => {
			const { alice, bob } = await makePair()
			const failed = alice.keys.transaction(async () => {
				await alice.repo.migrateSession(pn, lid)
				if (saves) await saveMapping(alice)
				throw new Error('caller failed')
			}, 'caller')
			await expect(failed).rejects.toThrow('caller failed')
			expect(alice.rows.has(pnRow)).toBe(true)
			expect(await alice.repo.validateSession(pn)).toEqual({ exists: true })
			await saveMapping(alice)
			await expectOneWorkingSession(alice, bob)
		}
	)

	it.each([true, false])('stays at the LID when a later move fails (pair saved in it: %s)', async saves => {
		const { alice, bob } = await makePair()
		await alice.repo.migrateSession(pn, lid)
		const failed = alice.keys.transaction(async () => {
			await alice.repo.migrateSession(pn, lid)
			if (saves) await saveMapping(alice)
			throw new Error('caller failed')
		}, 'caller')
		await expect(failed).rejects.toThrow('caller failed')
		expect(await decrypt(bob, aliceJid, await encrypt(alice, pn, 'still at the LID'))).toBe('still at the LID')
		await inject(alice, bob, pn)
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it.each(['before', 'while'])(
		'looks at the devices of a failed move that ended %s the next one waited',
		async when => {
			const { alice, bob } = await makePair()
			const other = makeParty()
			const devicePn = '2222222222:7@s.whatsapp.net'
			const deviceLid = '3333333333:7@lid'
			await inject(alice, other, devicePn)
			await decrypt(other, aliceJid, await encrypt(alice, devicePn, 'hello'))

			// the store has no list of the devices, and saves the copy of one before it fails
			const copy = structuredClone(alice.rows.get('session/2222222222.7'))
			const save = alice.holdSave(lidRow)
			const first = alice.repo.migrateSession(devicePn, deviceLid)
			await save.started
			const next = when === 'while' ? alice.repo.migrateSession(pn, lid) : undefined
			await new Promise(resolve => setImmediate(resolve))
			alice.rows.set('session/3333333333_1.7', copy)
			save.release(new Error('store is down'))
			await expect(first).rejects.toThrow('store is down')
			await (next ?? alice.repo.migrateSession(pn, lid))
			await saveMapping(alice)

			expect(alice.rows.has('session/2222222222.7')).toBe(false)
			expect(await decrypt(other, aliceJid, await encrypt(alice, devicePn, 'once'))).toBe('once')
			await expectOneWorkingSession(alice, bob)
		}
	)

	/** A move in a transaction of the caller, which others can see until `fail` undoes it. */
	const moveAndFail = async (alice: Party) => {
		let fail!: () => void
		const failing = new Promise<void>(resolve => (fail = resolve))
		let moved!: () => void
		const seen = new Promise<void>(resolve => (moved = resolve))
		const ended = alice.keys
			.transaction(async () => {
				await alice.repo.migrateSession(pn, lid)
				moved()
				await failing
				throw new Error('caller failed')
			}, 'caller')
			.catch(() => {})
		await seen
		return () => {
			fail()
			return ended
		}
	}

	it('is looked for again when the move that gave the LID was undone', async () => {
		const { alice, bob } = await makePair()
		const undo = await moveAndFail(alice)
		let release!: () => void
		const lock = alice.keys.transactWith(
			{ records: [{ type: 'session', id: '3333333333_1.0' }] },
			() => new Promise<void>(resolve => (release = resolve))
		)
		// has the LID, and waits for the row there
		const sent = encrypt(alice, pn, 'after the move was undone')
		for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
		await undo()
		release()
		await lock
		expect(await decrypt(bob, aliceJid, await sent)).toBe('after the move was undone')
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('moves with its pair only when a transaction of the app that moves it has ended', async () => {
		const { alice, bob } = await makePair()
		const undo = await moveAndFail(alice)
		// had it ended well, its save would have put an older copy over the session
		await expect(saveMapping(alice)).rejects.toThrow('a transaction that is still open')
		await undo()
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('leaves no copy behind when a move fails after the LID was deleted', async () => {
		const { alice, bob } = await makePair()
		const { transactWith } = alice.keys
		let failsNow = true
		// like files: the session is at the LID already when the save fails, and not yet deleted at the phone number
		alice.keys.transactWith = (scope, work) => {
			if (!failsNow || !scope.records.some(({ type }) => type === 'device-list')) return transactWith(scope, work)
			failsNow = false
			return transactWith(scope, async () => {
				const copy = structuredClone(alice.rows.get(pnRow))
				await work()
				alice.rows.set(lidRow, copy)
				throw new Error('store is down')
			})
		}

		const deleted = alice.repo.deleteSession([lid])
		const move = alice.repo.migrateSession(pn, lid)
		await expect(move).rejects.toThrow('store is down')
		await deleted
		expect(alice.rows.has(pnRow)).toBe(false)
		expect(alice.rows.has(lidRow)).toBe(false)
		await inject(alice, bob, pn)
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	describe('the session of a contact whose LID or number is part of a failed move', () => {
		const [otherPn, otherLid] = ['6666666666@s.whatsapp.net', '4444444444@lid']
		const failMove = async (alice: Party) => {
			const save = alice.holdSave(lidRow)
			const move = alice.repo.migrateSession(pn, lid)
			await save.started
			save.release(new Error('store is down'))
			await expect(move).rejects.toThrow('store is down')
		}

		it.each([
			['its number', 'the LID before', { pn, lid: otherLid }, pn, lid, 'session/4444444444_1.0'],
			['its LID', 'the number before', { pn: otherPn, lid }, otherPn, pn, lidRow],
			['only its number', 'the LID, which has another number', { pn: otherPn, lid }, pn, lid, pnRow]
		])('stays when %s is still in use and %s is deleted', async (_, __, pair, owner, deleted, row) => {
			const { alice, bob } = await makePair()
			await failMove(alice)
			// a transaction of the app saves only the pair
			await alice.keys.transaction(() => alice.repo.lidMapping.storeLIDPNMappings([pair]), 'app')
			await inject(alice, bob, owner)
			expect(alice.rows.has(row)).toBe(true)
			// the pair is only in the store by now
			;(alice.repo.lidMapping as any).mappingCache.flushAll()
			await alice.repo.deleteSession([deleted])
			expect(alice.rows.has(row)).toBe(true)
			expect(await decrypt(bob, aliceJid, await encrypt(alice, owner, 'still here'))).toBe('still here')
		})
	})

	it('is deleted while the moves of other contacts keep failing', async () => {
		const { alice, bob } = await makePair()
		const [otherPn, otherLid] = ['6666666666@s.whatsapp.net', '7777777777@lid']
		await inject(alice, bob, otherPn)
		// the note about a failed move makes the deletion look for copies
		const save = alice.holdSave(lidRow)
		const move = alice.repo.migrateSession(pn, lid)
		await save.started
		save.release(new Error('store is down'))
		await expect(move).rejects.toThrow('store is down')

		const { transactWith } = alice.keys
		let deletes = 0
		alice.keys.transactWith = async (scope, work) => {
			const isDeletion = scope.records.some(({ type, id }) => type === 'session' && id === '2222222222.0')
			if (isDeletion && !alice.keys.isInTransaction()) {
				// more than it ever needs, so that the test ends
				if (++deletes > 10) throw new Error('goes on for ever')
				const other = alice.holdSave('session/7777777777_1.0')
				const failing = alice.repo.migrateSession(otherPn, otherLid)
				await other.started
				other.release(new Error('store is down'))
				await expect(failing).rejects.toThrow('store is down')
			}

			return transactWith(scope, work)
		}

		await alice.repo.deleteSession([pn])
		expect(deletes).toBe(1)
		expect(alice.rows.has(pnRow)).toBe(false)
		expect(alice.rows.has(lidRow)).toBe(false)
	})

	it.each([pn, lid])('leaves no copy of a failed move behind when it is deleted by %s', async jid => {
		const { alice, bob } = await makePair()
		const copy = structuredClone(alice.rows.get(pnRow))
		const save = alice.holdSave(lidRow)
		const move = alice.repo.migrateSession(pn, lid)
		await save.started
		const deleted = alice.repo.deleteSession([jid])
		await new Promise(resolve => setImmediate(resolve))
		alice.rows.set(lidRow, copy)
		save.release(new Error('store is down'))
		await expect(move).rejects.toThrow('store is down')
		await deleted
		expect(alice.rows.has(pnRow)).toBe(false)
		expect(alice.rows.has(lidRow)).toBe(false)
		await inject(alice, bob, pn)
		await decrypt(bob, aliceJid, await encrypt(alice, pn, 'on a new session'))
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('saves no pair whose session could not move, and moves it the next time', async () => {
		const { alice, bob } = await makePair()
		const save = alice.holdSave(lidRow)
		const saved = saveMapping(alice)
		await save.started
		save.release(new Error('store is down'))
		await expect(saved).rejects.toThrow('store is down')
		expect(alice.rows.has('lid-mapping/2222222222')).toBe(false)
		expect(await decrypt(bob, aliceJid, await encrypt(alice, pn, 'still here'))).toBe('still here')
		await saveMapping(alice)
		await expectOneWorkingSession(alice, bob)
	})

	it('moves the session the next time when a failed save has stored the pair only', async () => {
		const { alice, bob } = await makePair()
		const save = alice.holdSave(lidRow)
		const saved = saveMapping(alice)
		await save.started
		// like files: one direction of the pair is written, the session is not
		alice.rows.set('lid-mapping/2222222222', '3333333333')
		save.release(new Error('store is down'))
		await expect(saved).rejects.toThrow('store is down')
		expect(await alice.repo.lidMapping.getLIDForPN(pn, { useUSync: false })).toBe(lid)
		expect(alice.rows.has(pnRow)).toBe(true)

		await saveMapping(alice)
		expect(alice.rows.get('lid-mapping/3333333333_reverse')).toBe('2222222222')
		await expectOneWorkingSession(alice, bob)
	})

	it('moves a device that an earlier move of the same contact did not know', async () => {
		const { alice } = await makePair()
		// this store has no device list and can't list its sessions, so only the devices named by the caller are known
		alice.rows.set('session/2222222222.7', alice.rows.get(pnRow))
		await alice.repo.migrateSession(pn, lid)
		expect(alice.rows.has('session/2222222222.7')).toBe(true)

		await alice.repo.lidMapping.storeLIDPNMappings([{ pn: '2222222222:7@s.whatsapp.net', lid: '3333333333:7@lid' }])
		expect(alice.rows.has('session/2222222222.7')).toBe(false)
		expect(alice.rows.has('session/3333333333_1.7')).toBe(true)
	})

	it.each(['before', 'during'])('moves a session of a device it did not know that is made %s the move', async when => {
		const { alice, bob } = await makePair()
		const device = '2222222222:7@s.whatsapp.net'
		const save = alice.holdSave('session/2222222222.7')
		let injected: Promise<void> | undefined
		// as another message would, not as a part of the move
		const outside = AsyncLocalStorage.snapshot()
		const start = () => {
			injected ??= outside(() => inject(alice, bob, device))
			// far enough to have looked up the address
			return new Promise<void>(resolve => setTimeout(resolve, 5))
		}

		if (when === 'before') await start()
		// the move has read which sessions there are, but nobody knows of it yet
		else
			alice.hooks.afterRead = (type, ids) => (type === 'session' && ids.includes(lidRow.slice(8)) ? start() : undefined)
		const saved = saveMapping(alice)
		await save.started
		await new Promise(resolve => setTimeout(resolve, 10))
		save.release()
		await Promise.all([saved, injected])
		expect(alice.rows.has('session/2222222222.7')).toBe(false)
		expect(alice.rows.has('session/3333333333_1.7')).toBe(true)
		await expectOneWorkingSession(alice, bob)
	})

	it.each([true, false])('moves a session made here for a device nobody names (listIds=%s)', async listsIds => {
		const { alice, bob } = await makePair({ listsIds })
		// the store is asked for its devices once
		await alice.repo.lidMapping.storeLIDPNMappings([{ pn: '7777777777@s.whatsapp.net', lid: '8888888888@lid' }])
		const device = '2222222222:7@s.whatsapp.net'
		await inject(alice, bob, device)
		await saveMapping(alice)
		expect(alice.rows.has('session/2222222222.7')).toBe(false)
		expect(alice.rows.has('session/3333333333_1.7')).toBe(true)
		await expectOneWorkingSession(alice, bob)
		expect(await decrypt(bob, aliceJid, await encrypt(alice, device, 'to device 7'))).toBe('to device 7')
	})

	it('does not keep the pairs of other contacts waiting for a save that never ends', async () => {
		const { alice, bob } = await makePair()
		const save = alice.holdSave(pnRow)
		const sent = encrypt(alice, pn, 'slow')
		await save.started
		const saved = saveMapping(alice)
		await new Promise(resolve => setTimeout(resolve, 10))
		await alice.repo.lidMapping.storeLIDPNMappings([{ pn: '7777777777@s.whatsapp.net', lid: '8888888888@lid' }])
		expect(alice.rows.get('lid-mapping/7777777777')).toBe('8888888888')
		save.release()
		expect(await decrypt(bob, aliceJid, await sent)).toBe('slow')
		await saved
		await expectOneWorkingSession(alice, bob)
	})

	const lockSession = (alice: Party, work: () => Promise<unknown>) =>
		alice.keys.transactWith({ records: [{ type: 'session', id: pnRow.slice(8) }] }, work)
	const lockPairs = (alice: Party, work: () => Promise<unknown>) => alice.keys.transaction(work, 'lid-mapping')
	const saveOther = (alice: Party) =>
		alice.repo.lidMapping.storeLIDPNMappings([{ pn: '7777777777@s.whatsapp.net', lid: '8888888888@lid' }])

	it.each([
		['saves a pair while it has the session', lockSession, saveOther],
		['uses the session while it has the pairs', lockPairs, (alice: Party) => encrypt(alice, pn, 'in it')]
	])('moves when an app %s', async (_, lock, work) => {
		const { alice, bob } = await makePair()
		const outside = AsyncLocalStorage.snapshot()
		let saved: Promise<void> | undefined
		await lock(alice, async () => {
			saved = outside(() => saveMapping(alice))
			// far enough to wait for a lock
			await new Promise(resolve => setTimeout(resolve, 10))
			await work(alice)
		})
		await saved
		await expectOneWorkingSession(alice, bob)
	})

	it('moves the device a message came from, also when the pair was saved just before', async () => {
		const { alice, bob } = await makePair()
		const { lidMapping } = alice.repo
		await inject(alice, bob, '2222222222:7@s.whatsapp.net')
		const lookup = lidMapping.getLIDForPN.bind(lidMapping)
		lidMapping.getLIDForPN = async jid => {
			const found = await lookup(jid)
			await saveMapping(alice)
			return found
		}

		const attrs = { id: 'A', t: '1', type: 'text', from: '2222222222:7@s.whatsapp.net', sender_lid: '3333333333:7@lid' }
		const enc = { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('not for us') }
		const stanza = { tag: 'message', attrs, content: [enc] }
		await decryptMessageNode(stanza, '1111111111@s.whatsapp.net', aliceJid, alice.repo, logger).decrypt()
		expect(alice.rows.has('session/2222222222.7')).toBe(false)
		expect(alice.rows.has('session/3333333333_1.7')).toBe(true)
	})

	it('stays at the newer LID when a transaction with the older pair fails afterwards', async () => {
		const { alice } = await makePair()
		const { lidMapping } = alice.repo
		const newer = '4444444444@lid'
		// the move is saved, and its pair only in a transaction that fails
		await alice.repo.migrateSession(pn, lid)
		const elsewhere = AsyncLocalStorage.snapshot()
		const failing = alice.keys.transaction(async () => {
			await saveMapping(alice)
			await elsewhere(() => lidMapping.storeLIDPNMappings([{ pn, lid: newer }]))
			throw new Error('not saved')
		}, 'other work')
		await expect(failing).rejects.toThrow('not saved')
		expect(await lidMapping.getLIDForPN(pn)).toBe(newer)
		expect(await lidMapping.getKnownLIDUser('2222222222')).toBe('4444444444')
	})

	it('is not used by a phone number that lost the LID while its message waited', async () => {
		const { alice, bob } = await makePair()
		await saveMapping(alice)
		const numbers = [pn, '6666666666@s.whatsapp.net', '7777777777@s.whatsapp.net']
		for (const [i, taker] of numbers.slice(1).entries()) {
			const save = alice.holdSave(lidRow)
			const first = encrypt(alice, lid, 'one')
			await save.started
			const taken = alice.repo.lidMapping.storeLIDPNMappings([{ pn: taker, lid }])
			// it is in the queue for the session before the message is
			for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve))
			const late = encrypt(alice, numbers[i]!, 'for the one who lost it').then(
				() => 'sent with the session of someone else',
				() => 'no session'
			)
			for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve))
			save.release()
			expect(await late).toBe('no session')
			await taken
			expect(await decrypt(bob, aliceJid, await first)).toBe('one')
			expect(await decrypt(bob, aliceJid, await encrypt(alice, taker, 'two'))).toBe('two')
		}
	})

	it('does not look for its address again because the pairs of others keep changing', async () => {
		const { alice, bob } = await makePair()
		const { lidMapping } = alice.repo
		const save = alice.holdSave(pnRow)
		const first = encrypt(alice, pn, 'one')
		await save.started
		let lookups = 0
		const known = lidMapping.getKnownLIDUser.bind(lidMapping)
		lidMapping.getKnownLIDUser = async user => {
			if (user === '2222222222') lookups++
			return known(user)
		}

		const next = encrypt(alice, pn, 'two')
		const others = ['6666666666@s.whatsapp.net', '7777777777@s.whatsapp.net']
		const before = lidMapping.undone
		for (let i = 0; i < 20; i++) {
			await lidMapping.storeLIDPNMappings([{ pn: others[i % 2]!, lid: '8888888888@lid' }])
		}

		expect(lidMapping.undone).toBeGreaterThan(before)
		save.release()
		expect(await decrypt(bob, aliceJid, await first)).toBe('one')
		expect(await decrypt(bob, aliceJid, await next)).toBe('two')
		expect(lookups).toBe(1)
	})

	describe('when an app keeps the session locked and waits for the move', () => {
		afterEach(() => {
			jest.useRealTimers()
		})

		/** Runs `work` as an app would that has the session locked, while others go on `outside` of that. */
		const lockAndRun = async (alice: Party, work: () => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
			// only the timers that a deadlock would wait for
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
			const outside = AsyncLocalStorage.snapshot()
			const turns = async () => {
				for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
			}

			let other: Promise<unknown> | undefined
			const app = alice.keys.transactWith({ records: [{ type: 'session', id: pnRow.slice(8) }] }, async () => {
				other = outside(meanwhile)
				await turns()
				jest.advanceTimersByTime(1_000)
				return work()
			})
			const results = Promise.allSettled([app, app.catch(() => {}).then(() => other)])
			await turns()
			// each time something else can get its turn
			for (let i = 0; i < 40; i++) {
				jest.advanceTimersByTime(1_000)
				await turns()
			}

			jest.useRealTimers()
			return results
		}

		it('lets the app save the pair itself', async () => {
			const { alice, bob } = await makePair()
			const save = () => saveMapping(alice)
			const [app, move] = await lockAndRun(alice, save, save)
			expect(app).toEqual({ status: 'fulfilled', value: undefined })
			expect(move.status).toBe('fulfilled')
			await expectOneWorkingSession(alice, bob)
		})

		it('moves the other contacts of the batch', async () => {
			const { alice, bob } = await makePair()
			const other = { pn: '7777777777@s.whatsapp.net', lid: '8888888888@lid' }
			await lockAndRun(
				alice,
				() => saveMapping(alice),
				() => alice.repo.lidMapping.storeLIDPNMappings([other, { pn, lid }])
			)
			expect(alice.rows.get('lid-mapping/7777777777')).toBe('8888888888')
			await expectOneWorkingSession(alice, bob)
		})

		it.each(['looks up its LID', 'sends to it'])('ends a lookup that the app waits for when it %s', async what => {
			let isOnline = false
			let answer!: () => void
			const answered = new Promise<void>(resolve => (answer = resolve))
			const { alice, bob } = await makePair({
				usync: async () => {
					if (!isOnline) return []
					await answered
					return [{ pn, lid }]
				}
			})
			isOnline = true
			const { lidMapping } = alice.repo
			const lookup = lidMapping.getLIDForPN(pn)
			await lockAndRun(
				alice,
				() => (what === 'sends to it' ? encrypt(alice, pn, 'in it') : lidMapping.getLIDForPN(pn)),
				async () => answer()
			)
			// the pair isn't saved, so the session is still at the phone number
			expect(await lookup).toBe(null)
			expect(await lidMapping.getLIDForPN(pn)).toBe(lid)
			await expectOneWorkingSession(alice, bob)
		})
	})

	/** as up to 7.3.0: the pair is saved, and the session is still at the phone number */
	const savePairOnly = (alice: Party) => {
		alice.rows.set('lid-mapping/2222222222', '3333333333')
		alice.rows.set('lid-mapping/3333333333_reverse', '2222222222')
	}

	it('stays at a phone number that gets another LID while its old LID is deleted', async () => {
		const { alice, bob } = await makePair()
		savePairOnly(alice)
		const other = '4444444444@lid'
		let deletion: Promise<unknown> | undefined
		await alice.keys.transactWith({ records: [{ type: 'session', id: '2222222222.0' }] }, async () => {
			// started outside this transaction, as by a message that comes in
			deletion = runOutside(() => alice.repo.deleteSession([lid]))
			for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
			await alice.repo.lidMapping.storeLIDPNMappings([{ pn, lid: other }])
		})
		await deletion
		expect(await decrypt(alice, other, await encrypt(bob, aliceJid, 'still here'))).toBe('still here')
	})

	it('is deleted with the LID when two transactions of an app each lock the session of the other contact', async () => {
		const { alice } = await makePair()
		savePairOnly(alice)
		const [otherRow, otherLid] = ['session/5555555555.0', '6666666666@lid']
		alice.rows.set('lid-mapping/5555555555', '6666666666')
		alice.rows.set('lid-mapping/6666666666_reverse', '5555555555')
		alice.rows.set(otherRow, alice.rows.get(pnRow))

		let locked = 0
		let goOn!: () => void
		const bothLocked = new Promise<void>(resolve => (goOn = resolve))
		const lockAndDelete = (id: string, jid: string) =>
			alice.keys.transactWith({ records: [{ type: 'session', id }] }, async () => {
				if (++locked === 2) goOn()
				await bothLocked
				await alice.repo.deleteSession([jid])
			})
		await Promise.all([lockAndDelete('2222222222.0', otherLid), lockAndDelete('5555555555.0', lid)])
		expect([alice.rows.has(pnRow), alice.rows.has(otherRow)]).toEqual([false, false])
	})

	it('does not take the place of a status session with another identity key', async () => {
		const { alice, bob } = await makePair()
		savePairOnly(alice)
		const newBob = makeParty()
		await inject(alice, newBob, '3333333333@lid')
		// the contact has a new key, and only the status session was made with it
		alice.rows.set(`${lidRow}_status`, alice.rows.get(lidRow))
		alice.rows.delete(lidRow)
		const identity = Buffer.from(alice.rows.get('identity-key/3333333333_1.0'))

		await expect(decrypt(alice, lid, await encrypt(bob, aliceJid, 'late'))).rejects.toThrow()
		expect(alice.rows.has(`${lidRow}_status`)).toBe(true)
		expect(alice.rows.has(pnRow)).toBe(true)
		expect(Buffer.from(alice.rows.get('identity-key/3333333333_1.0'))).toEqual(identity)
	})

	describe('in a transaction of an app that keeps the session locked', () => {
		/** Starts `other` outside the app's transaction, and `work` in it once `other` waits for the session. */
		const whileLocked = async (alice: Party, work: () => Promise<unknown>, other: () => Promise<unknown>) => {
			let locked!: () => void
			let goOn!: () => void
			const isLocked = new Promise<void>(resolve => (locked = resolve))
			const waits = new Promise<void>(resolve => (goOn = resolve))
			const app = alice.keys.transactWith({ records: [{ type: 'session', id: '2222222222.0' }] }, async () => {
				locked()
				await waits
				await work()
			})
			await isLocked
			const others = other()
			for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
			goOn()
			return Promise.allSettled([app, others])
		}

		it('can be deleted while a message to the contact is sent', async () => {
			const { alice } = await makePair()
			const [app] = await whileLocked(
				alice,
				() => alice.repo.deleteSession([pn]),
				() => encrypt(alice, pn, 'meanwhile')
			)
			expect(app.status).toBe('fulfilled')
			expect(alice.rows.has(pnRow)).toBe(false)
		})

		it('can be used for sending while it is deleted elsewhere', async () => {
			const { alice } = await makePair()
			const results = await whileLocked(
				alice,
				() => encrypt(alice, pn, 'in the app'),
				() => alice.repo.deleteSession([pn])
			)
			expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled'])
			expect(alice.rows.has(pnRow)).toBe(false)
		})
	})

	it('lets other work go on while a history sync brings thousands of pairs', async () => {
		const { alice, bob } = await makePair()
		const session = alice.rows.get(pnRow)
		const pairs = Array.from({ length: 3000 }, (_, i) => ({
			pn: `${4400000000 + i}@s.whatsapp.net`,
			lid: `${5500000000 + i}@lid`
		}))
		for (let i = 0; i < pairs.length; i += 2) alice.rows.set(`session/${4400000000 + i}.0`, session)
		let turns = 0
		let done = false
		const count = () => {
			turns++
			if (!done) setImmediate(count)
		}

		setImmediate(count)
		try {
			await alice.repo.lidMapping.storeLIDPNMappings([...pairs, { pn, lid }], { emit: false })
		} finally {
			done = true
		}

		expect(turns).toBeGreaterThan(100)
		expect([...alice.rows.keys()].filter(row => row.startsWith('session/44'))).toEqual([])
		expect([...alice.rows.keys()].filter(row => row.startsWith('session/55'))).toHaveLength(1500)
		expect((alice.repo.lidMapping as any).moves.size).toBe(0)
		await expectOneWorkingSession(alice, bob)
	})
})
