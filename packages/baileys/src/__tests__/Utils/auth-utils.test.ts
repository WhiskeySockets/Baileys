import { Boom } from '@hapi/boom'
import P from 'pino'
import type { AuthenticationCreds, Contact, SignalKeyStoreWithRecordTransaction } from '../../Types'
import { addTransactionCapability, assertMeId, initAuthCreds } from '../../Utils/auth-utils'

const credsWithMe = (me?: Partial<Contact>): AuthenticationCreds => ({
	...initAuthCreds(),
	me: me as Contact | undefined
})

describe('assertMeId', () => {
	it('returns me.id when authenticated', () => {
		const creds = credsWithMe({ id: '5511999999999@s.whatsapp.net' })
		expect(assertMeId(creds)).toBe('5511999999999@s.whatsapp.net')
	})

	it('throws Boom 401 when creds.me is undefined', () => {
		const creds = credsWithMe(undefined)
		try {
			assertMeId(creds)
			throw new Error('expected throw')
		} catch (err) {
			expect(err).toBeInstanceOf(Boom)
			expect((err as Boom).output.statusCode).toBe(401)
			expect((err as Error).message).toMatch(/not authenticated/)
		}
	})

	it('throws Boom 401 when me has no id', () => {
		const creds = credsWithMe({})
		expect(() => assertMeId(creds)).toThrow(/not authenticated/)
	})

	it('throws Boom 401 when me.id is empty string', () => {
		const creds = credsWithMe({ id: '' })
		expect(() => assertMeId(creds)).toThrow(/not authenticated/)
	})
})

describe('the log of a save that fails', () => {
	const session = { a: Buffer.from('content of the session') }
	it.each<[string, (keys: SignalKeyStoreWithRecordTransaction) => Promise<void>]>([
		['transaction', keys => keys.transaction(async () => keys.set({ session }), 'a')],
		[
			'transactWith',
			keys => keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => keys.set({ session }))
		]
	])('has what the error says, but nothing that the store has added to it: %s', async (_, change) => {
		const lines: object[] = []
		const logger = P({ level: 'error' }, { write: line => void lines.push(JSON.parse(line)) })
		// such as the command that failed
		const error = Object.assign(new RangeError('too large'), { command: { args: [session.a.toString()] } })
		const store = {
			get: async () => ({}),
			set: async () => {
				throw error
			}
		}
		const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		// the app gets all of it
		await expect(change(keys)).rejects.toBe(error)

		expect(JSON.stringify(lines)).not.toContain('content of the session')
		const err = { name: 'RangeError', message: 'too large' }
		expect(lines.at(-1)).toMatchObject({ err, msg: expect.stringMatching(/failed, rolling back$/) })
	})
})
