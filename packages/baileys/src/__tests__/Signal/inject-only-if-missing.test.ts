import { isSignalError } from 'libsignal'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { generateSignalPubKey } from '../../Utils/crypto'

const JID = '100000000001:1@lid'
const ID = '100000000001_1.1'

type LegacyRow = { _sessions: Record<string, { indexInfo: { closed: number } }> }

const setup = async () => {
	const rows = new Map<string, unknown>()
	const disk = { full: false }
	const keys = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])),
		set: async (data: Record<string, Record<string, unknown>>) => {
			if (disk.full) throw new Error('disk full')
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) rows.set(`${type}:${id}`, value)
			}
		}
	} as unknown as SignalKeyStore
	const logger = P({ level: 'silent' })
	const repository = makeLibSignalRepository(
		{
			creds: initAuthCreds(),
			keys: addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
		},
		logger
	)
	const { signedIdentityKey, signedPreKey, registrationId } = initAuthCreds()
	const session = {
		registrationId,
		identityKey: generateSignalPubKey(signedIdentityKey.public),
		signedPreKey: {
			keyId: signedPreKey.keyId,
			publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
			signature: signedPreKey.signature
		}
	}
	const baseKey = async () => Buffer.from((await repository.getSessionInfo(JID))!.baseKey).toString('hex')
	await repository.injectE2ESession({ jid: JID, session, onlyIfMissing: true })
	return { repository, disk, rows, session, baseKey, first: await baseKey() }
}

describe('injectE2ESession with onlyIfMissing', () => {
	it('keeps a session that works, and replaces it without the option', async () => {
		const { repository, session, baseKey, first } = await setup()
		await repository.injectE2ESession({ jid: JID, session, onlyIfMissing: true })
		expect(await baseKey()).toBe(first)
		await repository.injectE2ESession({ jid: JID, session })
		expect(await baseKey()).not.toBe(first)
	})

	it('replaces a session with another identity key, as after an identity change', async () => {
		const { repository, session, baseKey, first } = await setup()
		const { signedIdentityKey, signedPreKey, registrationId } = initAuthCreds()
		const renewed = {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
		expect(renewed.identityKey).not.toEqual(session.identityKey)
		await repository.injectE2ESession({ jid: JID, session: renewed, onlyIfMissing: true })
		const second = await baseKey()
		expect(second).not.toBe(first)
		await repository.injectE2ESession({ jid: JID, session: renewed, onlyIfMissing: true })
		expect(await baseKey()).toBe(second)
	})

	it('replaces a stored session that is closed', async () => {
		const { repository, rows, session, baseKey, first } = await setup()
		const row = structuredClone(rows.get(`session:${ID}`)) as LegacyRow
		for (const entry of Object.values(row._sessions)) entry.indexInfo.closed = 1
		rows.set(`session:${ID}`, row)
		expect((await repository.validateSession(JID)).exists).toBe(false)

		await repository.injectE2ESession({ jid: JID, session, onlyIfMissing: true })
		expect((await repository.validateSession(JID)).exists).toBe(true)
		expect(await baseKey()).not.toBe(first)
	})

	// parseAndInjectE2ESessions goes on after the first and stops after the second
	it('rejects with a SignalError for keys that cannot be used, and with the error of the store otherwise', async () => {
		const { repository, disk, session } = await setup()
		const signedPreKey = { ...session.signedPreKey, signature: Buffer.alloc(64) }
		const failure = (promise: Promise<void>) =>
			promise.then(
				() => undefined,
				(err: unknown) => err
			)
		expect(
			isSignalError(await failure(repository.injectE2ESession({ jid: JID, session: { ...session, signedPreKey } })))
		).toBe(true)

		disk.full = true
		const err = await failure(repository.injectE2ESession({ jid: JID, session }))
		expect(err).toEqual(new Error('disk full'))
		expect(isSignalError(err)).toBe(false)
	})
})
