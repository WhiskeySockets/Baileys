import { describe, expect, it } from '@jest/globals'
import type { SignalKeyStore } from '../../Types'
import { sessionFromGo } from '../../Utils/auth-store/records'
import { type InboundDecryption, inboundDecryptions } from '../../Utils/inbound-decryption'
import { fixtureRows } from '../TestUtils/auth-database'
import { baileysSide, openInMemory } from '../TestUtils/signal-side'

const PN = '222@s.whatsapp.net'
const group = '120363000000001@g.us'

const withInbound = (keysOf: (store: SignalKeyStore, leave: () => void) => SignalKeyStore) => {
	const me = openInMemory(true)
	let isLeft = false
	const inbound: InboundDecryption = { isLeftToNextSocket: () => isLeft }
	const writes: string[] = []
	const wrapped = keysOf(me.store, () => (isLeft = true))
	const keys: SignalKeyStore = {
		...wrapped,
		set: async data => {
			if (isLeft) writes.push(...Object.keys(data))
			await wrapped.set(data)
		}
	}
	return { me, inbound, writes, side: baileysSide(me.creds, keys) }
}

describe('a message that is left to the next socket', () => {
	it('moves no sender key', async () => {
		const peer = openInMemory(false, PN, '9222@lid')
		const sent = await peer.encryptGroup(group, 'hi')
		let armed = false
		const { me, inbound, writes, side } = withInbound((store, leave) => ({
			...store,
			get: async (type, ids) => {
				const found = await store.get(type, ids)
				// the read of both sender keys, under their locks
				if (armed && type === 'sender-key' && ids.length === 2) leave()
				return found
			}
		}))
		await side.decryptGroup(group, PN, { distribution: sent.distribution })
		await me.store.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
		const before = Object.keys(me.records['sender-key']!)
		armed = true
		const message = { group, authorJid: PN, msg: Buffer.from(sent.data, 'base64') }
		inboundDecryptions.set(message, inbound)
		await expect(side.repository.decryptGroupMessage(message)).rejects.toThrow('The socket was destroyed')
		expect({ writes, rows: Object.keys(me.records['sender-key']!) }).toEqual({ writes: [], rows: before })
	})

	it('moves no session when the LID arrives while it waits for the lock', async () => {
		const session = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		const { me, inbound, writes, side } = withInbound((store, leave) => ({
			...store,
			get: async (type, ids) => {
				const found = await store.get(type, ids)
				if (armed && type === 'session') leave()
				return found
			}
		}))
		let armed = false
		let release!: () => void
		const held = new Promise<void>(resolve => (release = resolve))
		// an earlier message of the same device, not yet listed under the phone number, has the lock
		const first = side.keys.transactWith!({ records: [{ type: 'session', id: '222.0' }] }, () => held)
		const message = { jid: PN, type: 'msg' as const, ciphertext: new Uint8Array(60) }
		inboundDecryptions.set(message, inbound)
		const second = side.repository.decryptMessage(message).then(
			() => 'done',
			(e: Error) => e.message
		)
		await new Promise(resolve => setTimeout(resolve, 20))
		await me.store.set({ session: { '222.0': session } })
		await side.repository.lidMapping.storeLIDPNMappings([{ lid: '9222@lid', pn: PN }])
		const before = Object.keys(me.records.session!)
		armed = true
		release()
		await first
		expect(await second).toContain('The socket was destroyed')
		expect({ writes, rows: Object.keys(me.records.session!) }).toEqual({ writes: [], rows: before })
	})
})

describe.each([
	['standard repository', false],
	['lidLayout repository', true]
])('odd LID address validation (%s)', (_, useLidLayout) => {
	it.each(['123.456@lid', '123:1.5@lid', '123:-1@lid', '123:4294967296@lid'])(
		'refuses %s in decryptMessage',
		async oddJid => {
			const me = openInMemory(useLidLayout)
			const side = baileysSide(me.creds, me.store)
			await expect(
				side.repository.decryptMessage({
					jid: oddJid,
					type: 'msg',
					ciphertext: new Uint8Array(60)
				})
			).rejects.toThrow(/invalid (address|device id)/i)
		}
	)
})
