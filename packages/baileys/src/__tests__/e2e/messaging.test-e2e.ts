import { jest } from '@jest/globals'
import { TestClient } from './helpers/test-client'

jest.setTimeout(60_000)

describe('Messaging (DM)', () => {
	let alice: TestClient
	let bob: TestClient

	beforeAll(async () => {
		;[alice, bob] = await Promise.all([TestClient.connect(), TestClient.connect()])
	})

	afterAll(async () => {
		await Promise.all([alice?.cleanup(), bob?.cleanup()])
	})

	test('alice sends a text message to bob', async () => {
		const text = `Hello Bob ${Date.now()}`
		const received = bob.waitForText(text)

		await alice.sock.sendMessage(bob.meJid, { text })
		const msg = await received

		expect(msg.key?.fromMe).toBe(false)
		expect(msg.message?.conversation || msg.message?.extendedTextMessage?.text).toBe(text)
	})

	test('received message carries the sender push name', async () => {
		const text = `Hello with push name ${Date.now()}`
		const received = bob.waitForText(text)

		await alice.sock.sendMessage(bob.meJid, { text })
		const msg = await received

		expect(msg.pushName).toBe(alice.pushName)
	})
})
