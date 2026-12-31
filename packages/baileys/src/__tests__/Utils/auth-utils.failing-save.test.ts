import { jest } from '@jest/globals'
import P from 'pino'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { memberInsert, withMemberInsert } from '../../Utils/member-pairs'

describe('a store that cannot save', () => {
	const failure = Object.assign(new Error('database is away'), { command: { args: ['private key'] } })
	const open = (maxCommitRetries = 3) => {
		const logger = P({ level: 'silent' })
		const logged: [string, unknown, string?][] = []
		for (const level of ['error', 'warn', 'info'] as const) {
			jest
				.spyOn(logger, level)
				.mockImplementation((data: unknown, text?: string) => void logged.push([level, data, text]))
		}

		const store = { failures: 0, tries: 0, isDeclined: false }
		const set: SignalKeyStore['set'] = async () => {
			store.tries++
			if (store.failures > 0 && store.failures--) throw failure
		}

		// gives nothing back when it has saved nothing, and `set` has to do it
		const insert = async () => {
			await set({})
			return store.isDeclined ? undefined : new Set<string>()
		}

		const keys = addTransactionCapability(withMemberInsert({ get: async () => ({}), set }, insert), logger, {
			maxCommitRetries,
			delayBetweenTriesMs: 1
		})
		const save = (id = '1') => keys.transaction(async () => keys.set({ 'lid-mapping': { [id]: '2' } }), id)
		const lines = () => logged.splice(0).map(([level, data, text]) => `${level}: ${text ?? data}`)
		const saveMembers = () => memberInsert(keys)!([{ pnUser: '1', lidUser: '2' }])
		return { store, keys, save, saveMembers, logged, lines }
	}

	it('is a warning if the next try works, with the reason and nothing that it was told to save', async () => {
		const { store, save, logged } = open()
		store.failures = 1
		await save()
		expect(store.tries).toBe(2)
		const err = { name: 'Error', message: failure.message, code: undefined, stack: failure.stack }
		expect(logged).toEqual([
			['warn', { err, types: ['lid-mapping'] }, 'could not save keys, messages wait until it works, retries left=2']
		])
	})

	it('is an error from the second failure on, and it says once when saving works again', async () => {
		const { store, save, lines } = open()
		store.failures = 2
		await save()
		expect(store.tries).toBe(3)
		expect(lines()).toEqual([
			'warn: could not save keys, messages wait until it works, retries left=2',
			'error: could not save keys, messages wait until it works, retries left=1',
			'info: keys are saved again'
		])

		await save()
		expect(lines()).toEqual([])
		store.failures = 1
		await save()
		expect(lines()).toEqual(['warn: could not save keys, messages wait until it works, retries left=2'])
	})

	it('stays an error for the next save after one was given up', async () => {
		const { store, save, lines } = open()
		store.failures = 4
		await expect(save()).rejects.toBe(failure)
		expect(store.tries).toBe(3)
		expect(lines()).toEqual([
			'warn: could not save keys, messages wait until it works, retries left=2',
			'error: could not save keys, messages wait until it works, retries left=1',
			'error: could not save keys, giving up, retries left=0',
			'error: transaction failed, rolling back'
		])

		await save()
		expect(lines()).toEqual([
			'error: could not save keys, messages wait until it works, retries left=2',
			'info: keys are saved again'
		])
	})

	it('is a warning for each of several saves that fail once at the same time', async () => {
		const { store, save, lines } = open()
		store.failures = 3
		await Promise.all([save('1'), save('2'), save('3')])
		expect(lines()).toEqual(Array(3).fill('warn: could not save keys, messages wait until it works, retries left=2'))
	})

	it('also counts from one save to the next without retries', async () => {
		const { store, save, lines } = open(0)
		store.failures = 2
		await expect(save()).rejects.toBe(failure)
		await expect(save()).rejects.toBe(failure)
		await save()
		expect(lines()).toEqual([
			'warn: could not save keys, giving up, retries left=0',
			'error: transaction failed, rolling back',
			'error: could not save keys, giving up, retries left=0',
			'error: transaction failed, rolling back',
			'info: keys are saved again'
		])
	})

	it('says the type for members of a group too, and is not over when their insert has saved nothing', async () => {
		const { store, save, saveMembers, logged, lines } = open(0)
		store.failures = 1
		await expect(saveMembers()).rejects.toBe(failure)
		expect(logged[0]?.[1]).toMatchObject({ types: ['lid-mapping'] })
		lines()

		store.isDeclined = true
		await saveMembers()
		expect(lines()).toEqual([])
		await save()
		expect(lines()).toEqual(['info: keys are saved again'])
	})

	it('is over when a save outside a transaction works', async () => {
		const { store, keys, save, lines } = open(0)
		store.failures = 1
		await expect(save()).rejects.toBe(failure)
		lines()

		await keys.set({ 'lid-mapping': {} })
		expect(lines()).toEqual([])
		await keys.set({ 'lid-mapping': { '1': '2' } })
		expect(lines()).toEqual(['info: keys are saved again'])
	})

	it('is not over after a transaction that had nothing to save', async () => {
		const { store, keys, save, lines } = open(0)
		store.failures = 1
		await expect(save()).rejects.toBe(failure)
		lines()

		// the key is not there, so nothing is left to delete
		await keys.transaction(async () => keys.set({ 'pre-key': { '1': null } }), 'keys')
		expect(lines().filter(line => line.startsWith('info'))).toEqual([])
		await save()
		expect(lines()).toEqual(['info: keys are saved again'])
	})
})
