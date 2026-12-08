import { jest } from '@jest/globals'
import { getInteractiveResponse, proto, type WAMessage } from '../../index'
import { TestClient } from './helpers/test-client'

jest.setTimeout(60_000)

describe('Interactive messages (DM)', () => {
	let alice: TestClient
	let bob: TestClient

	beforeAll(async () => {
		// keep a client that connected even if the other fails, so afterAll can close it
		const [a, b] = await Promise.allSettled([TestClient.connect(), TestClient.connect()])
		if (a.status === 'fulfilled') alice = a.value
		if (b.status === 'fulfilled') bob = b.value
		for (const r of [a, b]) if (r.status === 'rejected') throw r.reason
	})

	afterAll(async () => {
		await Promise.all([alice?.cleanup(), bob?.cleanup()])
	})

	test('bob receives native flow buttons and alice receives his quick reply', async () => {
		const body = `Pick a size ${Date.now()}`
		const received = bob.waitForMessage(m => m.message?.interactiveMessage?.body?.text === body)
		const sent = await alice.sock.sendMessage(bob.meJid, {
			interactive: {
				body,
				footer: 'Shop',
				nativeFlow: {
					buttons: [
						{ type: 'quick_reply', id: 'size_s', text: 'Small' },
						{ type: 'quick_reply', id: 'size_l', text: 'Large' }
					]
				}
			}
		})

		const msg = await received
		const nativeFlow = msg.message?.interactiveMessage?.nativeFlowMessage
		expect(nativeFlow?.messageVersion).toBe(1)
		expect(nativeFlow?.buttons?.map(b => JSON.parse(b.buttonParamsJson!).id)).toEqual(['size_s', 'size_l'])

		const reply = alice.waitForMessage(m => !!m.message?.templateButtonReplyMessage && !m.key?.fromMe)
		await bob.sock.sendMessage(
			alice.meJid,
			{ buttonReply: { id: 'size_l', displayText: 'Large', index: 1 }, type: 'template' },
			{ quoted: msg as WAMessage }
		)

		const response = getInteractiveResponse(await reply)
		expect(response).toMatchObject({ type: 'template', id: 'size_l', text: 'Large', index: 1, quotedId: sent!.key.id })
	})

	test('bob receives a list and alice receives his row choice', async () => {
		const body = `Choose a drink ${Date.now()}`
		const received = bob.waitForMessage(m => m.message?.listMessage?.description === body)
		await alice.sock.sendMessage(bob.meJid, {
			list: {
				body,
				buttonText: 'Open menu',
				sections: [{ title: 'Hot', rows: [{ id: 'tea', title: 'Tea', description: 'Black tea' }] }]
			}
		})

		const msg = await received
		expect(msg.message?.listMessage?.listType).toBe(proto.Message.ListMessage.ListType.SINGLE_SELECT)
		expect(msg.message?.listMessage?.sections?.[0]?.rows?.[0]?.rowId).toBe('tea')

		const reply = alice.waitForMessage(m => !!m.message?.listResponseMessage && !m.key?.fromMe)
		await bob.sock.sendMessage(alice.meJid, {
			listReply: {
				title: 'Tea',
				description: 'Black tea',
				listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
				singleSelectReply: { selectedRowId: 'tea' }
			}
		})

		expect(getInteractiveResponse(await reply)).toMatchObject({ type: 'list', id: 'tea', title: 'Tea' })
	})

	test('bob receives reply buttons and alice receives his button reply', async () => {
		const body = `Continue? ${Date.now()}`
		const received = bob.waitForMessage(m => m.message?.buttonsMessage?.contentText === body)
		await alice.sock.sendMessage(bob.meJid, {
			replyButtons: { body, buttons: [{ id: 'yes', text: 'Yes' }] }
		})

		const msg = await received
		expect(msg.message?.buttonsMessage?.headerType).toBe(proto.Message.ButtonsMessage.HeaderType.EMPTY)

		const reply = alice.waitForMessage(m => !!m.message?.buttonsResponseMessage && !m.key?.fromMe)
		await bob.sock.sendMessage(alice.meJid, {
			buttonReply: { id: 'yes', displayText: 'Yes', index: 0 },
			type: 'plain'
		})

		expect(getInteractiveResponse(await reply)).toMatchObject({ type: 'buttons', id: 'yes', text: 'Yes' })
	})

	test('alice receives a native flow response with its params', async () => {
		const reply = alice.waitForMessage(m => !!m.message?.interactiveResponseMessage && !m.key?.fromMe)
		await bob.sock.sendMessage(alice.meJid, {
			nativeFlowResponse: { name: 'galaxy_message', params: { flow_token: 'abc' }, body: 'Sent' }
		})

		expect(getInteractiveResponse(await reply)).toMatchObject({
			type: 'native_flow',
			name: 'galaxy_message',
			params: { flow_token: 'abc' },
			text: 'Sent'
		})
	})
})
