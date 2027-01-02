import { jest } from '@jest/globals'
import type { SignalDataTypeMap, SignalKeyStoreWithRecordTransaction } from '../../Types'
import { addTransactionCapability, issueTcTokenIfNeeded, readTcToken } from '../../Utils'
import type { ILogger } from '../../Utils/logger'
import { TC_TOKEN_INDEX_KEY } from '../../Utils/tc-token-utils'
import type { BinaryNode } from '../../WABinary'

type TcTokenEntry = SignalDataTypeMap['tctoken']

const PEER_PN = '15550000002@s.whatsapp.net'
const PEER_LID = '99990000002@lid'
const TOKEN = new Uint8Array([1, 2, 3])
const nowSeconds = () => Math.floor(Date.now() / 1000)
// older than the four weekly buckets a token stays valid for
const EXPIRED_TS = String(nowSeconds() - 60 * 86400)

const makeKeys = (initial: Record<string, TcTokenEntry> = {}) => {
	const store = new Map<string, TcTokenEntry>(Object.entries(initial))
	const keys = {
		get: jest.fn(async (_type: string, ids: string[]) => {
			const out: Record<string, TcTokenEntry> = {}
			for (const id of ids) {
				const entry = store.get(id)
				if (entry) out[id] = entry
			}

			return out
		}),
		set: jest.fn(async (data: { tctoken?: Record<string, TcTokenEntry | null> }) => {
			for (const [id, entry] of Object.entries(data.tctoken ?? {})) {
				if (entry) store.set(id, entry)
				else store.delete(id)
			}
		}),
		transaction: async <T>(work: () => Promise<T>) => work(),
		transactWith: async <T>(_scope: unknown, work: () => Promise<T>) => work(),
		isInTransaction: () => false
	}
	return { store, keys: keys as unknown as SignalKeyStoreWithRecordTransaction & typeof keys }
}

const makeLogger = () => {
	const debug = jest.fn()
	const logger = { debug, trace: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as ILogger
	return { logger, debug }
}

const makeSocket = (keys: SignalKeyStoreWithRecordTransaction, lidForPn: Record<string, string> = {}) => {
	const issuePrivacyTokens = jest.fn<(jids: string[], timestamp?: number) => Promise<BinaryNode>>(async () => ({
		tag: 'iq',
		attrs: {}
	}))
	return {
		authState: { keys },
		signalRepository: {
			lidMapping: {
				getLIDForPN: async (pn: string) => lidForPn[pn] ?? null,
				getPNForLID: async (lid: string) => Object.keys(lidForPn).find(pn => lidForPn[pn] === lid) ?? null
			}
		},
		serverProps: { lidTrustedTokenIssueToLid: true },
		issuePrivacyTokens
	}
}

describe('readTcToken', () => {
	it('returns an unexpired token stored under the peer LID', async () => {
		const { keys } = makeKeys({ [PEER_LID]: { token: Buffer.from(TOKEN), timestamp: String(nowSeconds()) } })
		const sock = makeSocket(keys, { [PEER_PN]: PEER_LID })

		await expect(readTcToken(sock, PEER_PN)).resolves.toEqual(Buffer.from(TOKEN))
	})

	it('returns nothing for an expired or empty token', async () => {
		const { keys } = makeKeys({
			'expired@lid': { token: Buffer.from(TOKEN), timestamp: EXPIRED_TS },
			'empty@lid': { token: Buffer.alloc(0), timestamp: String(nowSeconds()) }
		})
		const sock = makeSocket(keys)

		await expect(readTcToken(sock, 'expired@lid')).resolves.toBeUndefined()
		await expect(readTcToken(sock, 'empty@lid')).resolves.toBeUndefined()
		await expect(readTcToken(sock, 'missing@lid')).resolves.toBeUndefined()
	})

	it('returns nothing and logs when the store fails', async () => {
		const { keys } = makeKeys()
		keys.get.mockRejectedValueOnce(new Error('store down'))
		const { logger, debug } = makeLogger()

		await expect(readTcToken(makeSocket(keys), PEER_LID, logger)).resolves.toBeUndefined()
		expect(debug).toHaveBeenCalledWith(expect.objectContaining({ jid: PEER_LID }), 'failed to read tctoken')
	})
})

describe('issueTcTokenIfNeeded', () => {
	it('keeps the token with its timestamp in a job after a transaction', async () => {
		const { keys, store } = makeKeys()
		const tx = addTransactionCapability(keys, makeLogger().logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const sock = makeSocket(tx)
		const attrs = { type: 'trusted_contact', t: String(nowSeconds()) }
		sock.issuePrivacyTokens.mockResolvedValue({
			tag: 'iq',
			attrs: {},
			content: [{ tag: 'tokens', attrs: {}, content: [{ tag: 'token', attrs, content: TOKEN }] }]
		})
		let start!: () => void
		const ready = new Promise<void>(resolve => (start = resolve))
		let pending: Promise<void> | undefined
		await tx.transaction(async () => {
			pending = ready.then(() => issueTcTokenIfNeeded(sock, PEER_LID))
		}, 'app')
		start()
		await pending
		expect(store.get(PEER_LID)).toMatchObject({ token: Buffer.from(TOKEN), senderTimestamp: expect.any(Number) })
	})

	it('issues a token to a regular user and records when it was sent', async () => {
		const { keys, store } = makeKeys()
		const sock = makeSocket(keys, { [PEER_PN]: PEER_LID })

		await issueTcTokenIfNeeded(sock, PEER_PN)

		expect(sock.issuePrivacyTokens).toHaveBeenCalledWith([PEER_LID], expect.any(Number))
		expect(store.get(PEER_LID)?.senderTimestamp).toBe(sock.issuePrivacyTokens.mock.calls[0]![1])
		expect(store.has(TC_TOKEN_INDEX_KEY)).toBe(true)
	})

	it('skips PSA, bots and tokens already sent in the current bucket', async () => {
		const { keys } = makeKeys({ [PEER_LID]: { token: Buffer.alloc(0), senderTimestamp: nowSeconds() } })
		const sock = makeSocket(keys)

		await issueTcTokenIfNeeded(sock, '0@s.whatsapp.net')
		await issueTcTokenIfNeeded(sock, '13135550001@s.whatsapp.net')
		await issueTcTokenIfNeeded(sock, PEER_LID)

		expect(sock.issuePrivacyTokens).not.toHaveBeenCalled()
	})

	it('sends one request for concurrent calls on the same peer', async () => {
		const { keys } = makeKeys()
		const sock = makeSocket(keys)
		let release!: () => void
		sock.issuePrivacyTokens.mockImplementationOnce(
			() => new Promise(resolve => (release = () => resolve({ tag: 'iq', attrs: {} })))
		)

		const first = issueTcTokenIfNeeded(sock, PEER_LID)
		await new Promise(resolve => setImmediate(resolve))
		await issueTcTokenIfNeeded(sock, PEER_LID)
		release()
		await first

		expect(sock.issuePrivacyTokens).toHaveBeenCalledTimes(1)
	})

	it('logs a failed request and retries on the next send', async () => {
		const { keys, store } = makeKeys()
		const sock = makeSocket(keys)
		sock.issuePrivacyTokens.mockRejectedValueOnce(new Error('iq failed'))
		const { logger, debug } = makeLogger()

		await issueTcTokenIfNeeded(sock, PEER_LID, logger)
		expect(debug).toHaveBeenCalledWith(expect.anything(), 'tctoken issuance failed')
		expect(store.get(PEER_LID)?.senderTimestamp).toBeUndefined()

		await issueTcTokenIfNeeded(sock, PEER_LID, logger)
		expect(sock.issuePrivacyTokens).toHaveBeenCalledTimes(2)
		expect(store.get(PEER_LID)?.senderTimestamp).toBeDefined()
	})
})
