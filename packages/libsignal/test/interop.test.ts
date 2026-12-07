import { describe, expect, it } from '@jest/globals'
import { addressToString, createAddress, decrypt, encrypt, type EncryptedMessage, processPreKeyBundle } from '../src/index.js'
import { isLegacySessionRecord } from '../src/session-format.js'
import { Party, read, text, v6 } from './helpers.js'

/* eslint-disable @typescript-eslint/no-explicit-any */
const aliceAddress = createAddress('alice', 1)
const bobAddress = createAddress('bob', 2)

const address6 = (address: { name: string; deviceId: number }) => new v6.ProtocolAddress(address.name, address.deviceId)

/** Sends and receives through either library, chosen per call. */
const as7 = (party: Party, peer: typeof aliceAddress) => ({
	send: (message: string) => encrypt(party.store(), peer, text(message)),
	receive: async (message: EncryptedMessage) => read(await decrypt(party.store(), peer, message))
})

const as6 = (party: Party, peer: typeof aliceAddress) => {
	const cipher = () => new v6.SessionCipher(party.storage6(), address6(peer))
	return {
		send: async (message: string): Promise<EncryptedMessage> => {
			const { type, body } = await cipher().encrypt(Buffer.from(message))
			return { type: type === 3 ? 'pkmsg' : 'msg', ciphertext: new Uint8Array(body) }
		},
		receive: async ({ type, ciphertext }: EncryptedMessage): Promise<string> => {
			const body = Buffer.from(ciphertext)
			const plaintext =
				type === 'pkmsg' ? await cipher().decryptPreKeyWhisperMessage(body) : await cipher().decryptWhisperMessage(body)
			return Buffer.from(plaintext).toString()
		}
	}
}

describe('interop with libsignal-node 6.0.1', () => {
	it('a 7.x sender opens a session with a 6.x receiver and both reply', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(2))

		const aliceSide = as7(alice, bobAddress)
		const bobSide = as6(bob, aliceAddress)

		const opener = await aliceSide.send('hello from 7')
		expect(opener.type).toBe('pkmsg')
		expect(await bobSide.receive(opener)).toBe('hello from 7')
		// 6.x consumed the one-time pre-key the 7.x side picked.
		expect(bob.preKeys.has(2)).toBe(false)

		const reply = await bobSide.send('hello from 6')
		expect(reply.type).toBe('msg')
		expect(await aliceSide.receive(reply)).toBe('hello from 6')

		for (let i = 0; i < 3; i++) {
			const next = await aliceSide.send(`7 -> 6 #${i}`)
			expect(next.type).toBe('msg')
			expect(await bobSide.receive(next)).toBe(`7 -> 6 #${i}`)
		}
	})

	it('a 6.x sender opens a session with a 7.x receiver and both reply', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await new v6.SessionBuilder(alice.storage6(), address6(bobAddress)).initOutgoing(bob.device6(3))

		const aliceSide = as6(alice, bobAddress)
		const bobSide = as7(bob, aliceAddress)

		const opener = await aliceSide.send('hello from 6')
		expect(opener.type).toBe('pkmsg')
		expect(await bobSide.receive(opener)).toBe('hello from 6')
		expect(bob.preKeys.has(3)).toBe(false)
		expect(bob.identities.get(addressToString(aliceAddress))).toEqual(alice.identity.public)

		const reply = await bobSide.send('hello from 7')
		expect(reply.type).toBe('msg')
		expect(await aliceSide.receive(reply)).toBe('hello from 7')

		const next = await aliceSide.send('6 -> 7 again')
		expect(next.type).toBe('msg')
		expect(await bobSide.receive(next)).toBe('6 -> 7 again')
	})

	it('accepts out-of-order messages across libraries', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
		const aliceSide = as7(alice, bobAddress)
		const bobSide = as6(bob, aliceAddress)

		expect(await bobSide.receive(await aliceSide.send('open'))).toBe('open')
		expect(await aliceSide.receive(await bobSide.send('ack'))).toBe('ack')

		const first = await bobSide.send('first')
		const second = await bobSide.send('second')
		expect(await aliceSide.receive(second)).toBe('second')
		expect(await aliceSide.receive(first)).toBe('first')
	})
})

describe('stored session compatibility with 6.0.1', () => {
	const converse = async (
		aliceSide: ReturnType<typeof as7>,
		bobSide: ReturnType<typeof as7>,
		label: string
	) => {
		const toBob = await aliceSide.send(`${label}: a -> b`)
		expect(await bobSide.receive(toBob)).toBe(`${label}: a -> b`)
		const toAlice = await bobSide.send(`${label}: b -> a`)
		expect(await aliceSide.receive(toAlice)).toBe(`${label}: b -> a`)
	}

	it('6.x loads and continues a session record 7.x wrote, and 7.x picks it back up', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await processPreKeyBundle(alice.store(), bobAddress, bob.bundle(1))
		await converse(as7(alice, bobAddress), as7(bob, aliceAddress), '7.x on both sides')

		const row = alice.sessions.get(addressToString(bobAddress))
		expect(isLegacySessionRecord(row)).toBe(true)
		expect(v6.SessionRecord.deserialize(JSON.parse(JSON.stringify(row))).haveOpenSession()).toBe(true)

		// Roll both devices back to 6.x on the rows 7.x wrote.
		await converse(as6(alice, bobAddress), as6(bob, aliceAddress), 'rolled back to 6.x')
		// And upgrade again.
		await converse(as7(alice, bobAddress), as7(bob, aliceAddress), 'upgraded again')
	})

	it('7.x loads and continues a session record 6.x wrote', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await new v6.SessionBuilder(alice.storage6(), address6(bobAddress)).initOutgoing(bob.device6(1))
		await converse(as6(alice, bobAddress), as6(bob, aliceAddress), '6.x on both sides')

		await converse(as7(alice, bobAddress), as7(bob, aliceAddress), 'upgraded to 7.x')
		await converse(as6(alice, bobAddress), as7(bob, aliceAddress), 'mixed')
		await converse(as7(alice, bobAddress), as6(bob, aliceAddress), 'mixed the other way')
	})

	it('7.x reads a 6.x record with a pending pre-key and still sends a pkmsg', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		await new v6.SessionBuilder(alice.storage6(), address6(bobAddress)).initOutgoing(bob.device6(2))

		const opener = await as7(alice, bobAddress).send('first, from an upgraded sender')
		expect(opener.type).toBe('pkmsg')
		expect(await as6(bob, aliceAddress).receive(opener)).toBe('first, from an upgraded sender')
	})
})
