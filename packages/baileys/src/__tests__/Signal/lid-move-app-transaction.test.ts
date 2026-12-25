/**
 * An app saves a LID-PN pair in a transaction of its own and keeps that open, while others use the contact's session.
 * Only the pair is part of that transaction, and no session is put back when it ends, so each message uses its own key.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from 'protococktail'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const pn = '2222222222@s.whatsapp.net'
const lid = '3333333333@lid'
const pnId = '2222222222.0'
const lidId = '3333333333_1.0'
const aliceJid = '1111111111@lid'

const memoryStore = (): SignalKeyStore => {
	const rows = new Map<string, any>()
	return {
		get: async (type, ids) =>
			Object.fromEntries(ids.flatMap(id => (rows.has(`${type}/${id}`) ? [[id, rows.get(`${type}/${id}`)]] : []))),
		set: async (data: SignalDataSet) => {
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
}

let folder: string
const closers: Array<() => unknown> = []
const stores = {
	'in memory': async () => memoryStore(),
	SQLite: async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		closers.push(close)
		return state.keys
	},
	'multi-file': async () => (await useMultiFileAuthState(await mkdtemp(join(folder, 'auth-')))).state.keys
}

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), 'baileys-lid-move-'))
})
afterEach(async () => {
	for (const close of closers.splice(0)) await close()
})
afterAll(() => rm(folder, { recursive: true, force: true }))

const makeParty = (store: SignalKeyStore) => {
	const logger = P({ level: 'silent' })
	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	return { creds, keys, store, repo: makeLibSignalRepository({ creds, keys }, logger) }
}

type Party = ReturnType<typeof makeParty>
let preKeyId = 0
const inject = async (from: Party, to: Party, jid: string) => {
	const preKey = Curve.generateKeyPair()
	const keyId = ++preKeyId
	await to.store.set({ 'pre-key': { [keyId]: preKey } })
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

type Message = Awaited<ReturnType<Party['repo']['encryptMessage']>>
const encrypt = (from: Party, jid: string, text: string) => from.repo.encryptMessage({ jid, data: Buffer.from(text) })
const decrypt = async (at: Party, jid: string, message: Message) =>
	Buffer.from(await at.repo.decryptMessage({ jid, ...message })).toString()

/** The chain and the place in it that a message took its key from. */
const keyOf = ({ type, ciphertext }: Message) => {
	const inner = type === 'pkmsg' ? proto.PreKeySignalMessage.decode(ciphertext.subarray(1)).message! : ciphertext
	const { ratchetKey, counter } = proto.SignalMessage.decode(inner.subarray(1, -8))
	return `${Buffer.from(ratchetKey!).toString('hex')}/${counter ?? 0}`
}

const session = async ({ store }: Party, id: string) => (await store.get('session', [id]))[id]
const savePair = (alice: Party) => alice.repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
const turns = async (count = 10) => {
	for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve))
}

/** Alice and Bob have talked. With `both`, there is a session at the number and a newer one at the LID. */
const makePair = async (
	store: () => Promise<SignalKeyStore> = stores['in memory'],
	start: 'number' | 'both' = 'number'
) => {
	const alice = makeParty(await store())
	const bob = makeParty(memoryStore())
	const talk = async () => {
		await inject(alice, bob, pn)
		await decrypt(bob, aliceJid, await encrypt(alice, pn, 'hello'))
		await decrypt(alice, pn, await encrypt(bob, aliceJid, 'hi'))
	}

	await talk()
	if (start === 'both') {
		const older = await session(alice, pnId)
		await talk()
		const [newer, identity] = [await session(alice, pnId), (await alice.store.get('identity-key', [pnId]))[pnId]]
		await alice.store.set({ session: { [lidId]: newer!, [pnId]: older! }, 'identity-key': { [lidId]: identity! } })
	}

	return { alice, bob }
}

const isNoSession = (error: any) => /no.*session|session.*not found/i.test(`${error?.code} ${error?.message}`)

/** Sends from Alice to Bob, and checks that Bob can open it and that no other message had its key. */
const makeSender = (alice: Party, bob: Party) => {
	const used = new Map<string, string>()
	/** As a socket does: without a session it makes a new one first. */
	const encryptOnce = async (jid: string, text: string) => {
		const message = await encrypt(alice, jid, text).catch(async error => {
			if (!isNoSession(error)) throw error
			await inject(alice, bob, jid)
			return encrypt(alice, jid, text)
		})
		const key = keyOf(message)
		expect({ text, sharesKeyWith: used.get(key) }).toEqual({ text, sharesKeyWith: undefined })
		used.set(key, text)
		return message
	}

	const send = async (jid: string, text: string) => {
		const message = await encryptOnce(jid, text)
		expect(await decrypt(bob, aliceJid, message)).toBe(text)
	}

	return { encryptOnce, send }
}

/** An app's transaction that saves the pair and stays open until `end`. */
const openTransaction = async (alice: Party, work: () => Promise<unknown> = () => savePair(alice)) => {
	let end!: (error?: Error) => void
	const ending = new Promise<Error | undefined>(resolve => (end = resolve))
	let reached!: () => void
	const worked = new Promise<void>(resolve => (reached = resolve))
	const ended = alice.keys.transaction(async () => {
		await work()
		reached()
		const error = await ending
		if (error) throw error
	}, 'app')
	await Promise.race([worked, ended])
	return { end, ended }
}

const actions = ['send', 'receive', 'both ways', 'delete', 'new session'] as const
const cases = (['number', 'both'] as const).flatMap(start =>
	[pn, lid].flatMap(jid =>
		actions.flatMap(action => [false, true].map(migrates => [start, jid, action, migrates] as const))
	)
)

describe.each(Object.entries(stores))('a pair saved in a transaction of the app, %s', (_, store) => {
	it.each(cases)(
		'each message uses its own key (sessions at: %s, others use %s to: %s, the app also moves them: %s)',
		async (start, jid, action, migrates) => {
			const { alice, bob } = await makePair(store, start)
			const { send } = makeSender(alice, bob)
			const app = await openTransaction(alice, async () => {
				await savePair(alice)
				if (migrates) await alice.repo.migrateSession(pn, lid)
			})

			if (action === 'send' || action === 'both ways') {
				for (const text of ['one', 'two']) await send(jid, text)
			}

			if (action === 'receive' || action === 'both ways') {
				for (const text of ['three', 'four']) {
					const message = await encrypt(bob, aliceJid, text)
					// the LID has no session yet when only the pair was saved
					const got = await decrypt(alice, jid, message).catch(error => {
						if (start === 'both' || !isNoSession(error)) throw error
						return text
					})
					expect(got).toBe(text)
				}
			}

			if (action === 'delete') await alice.repo.deleteSession([jid])
			if (action === 'new session') {
				await inject(alice, bob, jid)
				await send(jid, 'on the new session')
			}

			app.end()
			await app.ended
			for (const address of [pn, lid]) await send(address, `after it, to ${address}`)
			for (const address of [pn, lid]) {
				expect(await decrypt(alice, address, await encrypt(bob, aliceJid, 'answer'))).toBe('answer')
			}
		}
	)

	it('each message uses its own key and can be opened, in any order', async () => {
		const rounds = store === stores['in memory'] ? 60 : 15
		for (let seed = 1; seed <= rounds; seed++) {
			// mulberry32
			let state = seed
			const random = () => {
				state = (state + 0x6d2b79f5) | 0
				let t = Math.imul(state ^ (state >>> 15), 1 | state)
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296
			}

			const oneOf = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
			const start = oneOf(['number', 'both'] as const)
			const { alice, bob } = await makePair(store, start)
			const { encryptOnce } = makeSender(alice, bob)
			const sent: Array<[Message, string]> = []
			const send = async (jid: string, text: string) => {
				sent.push([await encryptOnce(jid, text), text])
			}

			const receive = async (jid: string, text: string) => {
				const message = await encrypt(bob, aliceJid, text)
				await turns(Math.floor(random() * 4))
				// with a session at both, the contact uses the one at the LID
				const got = await decrypt(alice, start === 'both' ? lid : jid, message).catch(error => {
					// only the pair was saved, so the LID has no session or a new one, and the contact is asked to send it again
					if (start === 'both') throw error
					return text
				})
				expect(got).toBe(text)
			}

			const [fails, sendsInside] = [random() < 0.25, random() < 0.5]
			const plan = Array.from({ length: 3 }, () => Math.floor(random() * 8))
			const work = async () => {
				await turns(plan[0])
				// what a failed transaction sent would be undone, so an app sends it only in one that ends well
				if (sendsInside && !fails) await send(pn, `${seed}: inside, before the pair`)
				await savePair(alice)
				await turns(plan[1])
				if (sendsInside && !fails) await send(oneOf([pn, lid]), `${seed}: inside, after the pair`)
				await turns(plan[2])
				if (fails) throw new Error('app failed')
			}

			// an app that uses the session in its transaction keeps it locked
			const records = [pnId, lidId].flatMap(id => [
				{ type: 'session' as const, id },
				{ type: 'session' as const, id: `${id}_status` },
				{ type: 'identity-key' as const, id }
			])
			const app = sendsInside ? alice.keys.transactWith({ records }, work) : alice.keys.transaction(work, 'app')
			const others = Array.from({ length: 6 }, async (_, i) => {
				const [does, jid, wait] = [oneOf([send, receive]), oneOf([pn, lid]), Math.floor(random() * 25)]
				await turns(wait)
				await does(jid, `${seed}: other ${i}`)
			})
			const [ended, ...rest] = await Promise.allSettled([app, ...others])
			expect({ seed, status: ended.status }).toEqual({ seed, status: fails ? 'rejected' : 'fulfilled' })
			for (const result of rest) if (result.status === 'rejected') throw result.reason

			for (const [message, text] of sent) expect(await decrypt(bob, aliceJid, message)).toBe(text)
		}
	}, 60_000)
})

describe('the sessions of a pair saved in a transaction of the app', () => {
	it('move with the next save of the pair when it fails', async () => {
		const { alice, bob } = await makePair()
		const before = await session(alice, pnId)
		const app = await openTransaction(alice)
		app.end(new Error('app failed'))
		await expect(app.ended).rejects.toThrow('app failed')
		expect(await session(alice, pnId)).toBe(before)
		expect(await alice.repo.lidMapping.getLIDForPN(pn)).toBe(null)
		await savePair(alice)
		expect(await session(alice, pnId)).toBeUndefined()
		await makeSender(alice, bob).send(lid, 'still the same session')
	})

	it('stay where they are when both addresses have one, until a move outside of it', async () => {
		const { alice, bob } = await makePair(undefined, 'both')
		const before = [await session(alice, pnId), await session(alice, lidId)]
		const app = await openTransaction(alice, () => alice.repo.migrateSession(pn, lid))
		app.end()
		await app.ended
		expect([await session(alice, pnId), await session(alice, lidId)]).toEqual(before)
		await savePair(alice)
		expect(await session(alice, pnId)).toBeUndefined()
		await makeSender(alice, bob).send(pn, 'after it')
	})
})
