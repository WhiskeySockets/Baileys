import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { getNextPreKeys } from '../../Utils/signal'

it('keeps the returned pre-key map separate from the records retained by a store', async () => {
	let saved: SignalDataSet = {}
	const keys: SignalKeyStore = {
		get: async () => ({}),
		set: async data => {
			saved = data
		}
	}
	const { preKeys } = await getNextPreKeys({ creds: initAuthCreds(), keys }, 2)
	delete preKeys[1]
	expect(saved['pre-key']?.[1]).toBeDefined()
})
