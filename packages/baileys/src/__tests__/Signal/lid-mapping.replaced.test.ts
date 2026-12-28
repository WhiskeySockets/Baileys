import { describe, expect, it } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { connect, makeAccount, makeKeys, settle } from '../TestUtils/reconnect'

const PN = '15550000001@s.whatsapp.net'
const OTHER_PN = '15550000002@s.whatsapp.net'
const pair = (user: number) => [{ pn: PN, lid: `${user}@lid` }]
const local = { useUSync: false }
const logger = P({ level: 'silent' })

describe('the pairs of a socket that has its login back', () => {
	const setUp = async () => {
		const account = makeAccount()
		const first = connect(account.state)
		await first.repository.lidMapping.storeLIDPNMappings(pair(900))
		return { ...account, first }
	}

	/** Another socket has the login for a while, and learns that the number has another LID */
	const learnInBetween = async ({ state }: Awaited<ReturnType<typeof setUp>>, pairs = pair(901)) => {
		const second = connect(state)
		await second.repository.lidMapping.storeLIDPNMappings(pairs)
		await second.leave(0)
	}

	/** Makes the reads of the store that begin from now on wait, until they are told to go on with what they found */
	const holdReads = ({ state: { keys } }: Awaited<ReturnType<typeof setUp>>) => {
		const { get } = keys
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		keys.get = async (type, ids) => {
			const found = await get(type, ids)
			await isTold
			return found
		}

		return { goOn, stopHolding: () => (keys.get = get) }
	}

	it('are those that the other one saved', async () => {
		const account = await setUp()
		await learnInBetween(account)
		account.first.takeOver()
		expect(await account.first.repository.lidMapping.getLIDForPN(PN, local)).toBe('901@lid')
	})

	describe.each([
		{ what: 'the LID', now: pair(901), expected: '901@lid' },
		{ what: 'the number', now: [{ pn: OTHER_PN, lid: '900@lid' }], expected: '15550000002:0@s.whatsapp.net' }
	])('when it was reading $what as it lost the login', ({ what, now, expected }) => {
		const readMeanwhile = async () => {
			const account = await setUp()
			const third = connect(account.state)
			const { lidMapping } = third.repository
			const ask = () => (what === 'the LID' ? lidMapping.getLIDForPN(PN, local) : lidMapping.getPNForLID('900@lid'))
			const { goOn, stopHolding } = holdReads(account)
			const reading = ask()
			await settle()
			stopHolding()
			await learnInBetween(account, now)
			third.takeOver()
			return { account, ask, goOn, reading }
		}

		it('are not what that read finds', async () => {
			const { ask, goOn, reading } = await readMeanwhile()
			goOn()
			await reading
			expect(await ask()).toBe(expected)
		})

		it('are read only once by those who ask at the same time, also when that read ends in between', async () => {
			const { account, ask, goOn, reading } = await readMeanwhile()
			const held = holdReads(account)
			const { get } = account.calls
			const asking = ask()
			await settle()
			goOn()
			await reading
			const again = ask()
			await settle()
			expect(account.calls.get).toBe(get + 1)
			held.goOn()
			expect(await Promise.all([asking, again])).toEqual([expected, expected])
		})

		it('do not come from that read when it asks again meanwhile', async () => {
			const { ask, goOn, reading } = await readMeanwhile()
			const asking = ask()
			await settle()
			goOn()
			await reading
			expect(await asking).toBe(expected)
		})
	})

	it('are saved again when they were saved before the other one', async () => {
		const account = await setUp()
		const third = connect(account.state)
		const { goOn, stopHolding } = holdReads(account)
		const saving = third.repository.lidMapping.storeLIDPNMappings(pair(900))
		await settle()
		stopHolding()
		await learnInBetween(account)
		third.takeOver()
		goOn()
		await saving
		expect(account.rows['lid-mapping']).toEqual({ '15550000001': '900', '900_reverse': '15550000001' })
	})

	it('are replaced in both directions when it learns a new one', async () => {
		const account = await setUp()
		await learnInBetween(account)
		// it has no login, but nobody else has it either
		await account.first.repository.lidMapping.storeLIDPNMappings(pair(902))
		expect(account.rows['lid-mapping']).toEqual({ '15550000001': '902', '902_reverse': '15550000001' })
	})
})

describe('the pairs that a socket reads before its login', () => {
	const makeSocket = ({ creds, keys: store }: ReturnType<typeof makeAccount>['state']) => {
		const { keys, takeOver } = makeKeys({ creds, keys: makeCacheableSignalKeyStore(store, logger) })
		return { takeOver, lidMapping: makeLibSignalRepository({ creds, keys }, logger).lidMapping }
	}

	it.each(['is still there', 'left before'])('are read again after it if the socket before %s', async when => {
		const { state } = makeAccount()
		const old = connect(state)
		await old.repository.lidMapping.storeLIDPNMappings(pair(900))
		const next = makeSocket(state)
		expect(await next.lidMapping.getLIDForPN(PN, local)).toBe('900@lid')
		await old.repository.lidMapping.storeLIDPNMappings(pair(901))
		if (when === 'left before') await old.leave(0)
		next.takeOver()
		expect(await next.lidMapping.getLIDForPN(PN, local)).toBe('901@lid')
	})
})
