import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proto, type WAMessage } from '../src'
import { confirmsSelection, selectMenuOption } from './business-menu'

const pn = '100@s.whatsapp.net'
const lid = '200@lid'
const group = '123@g.us'
const sent = { key: { remoteJid: pn, id: 'sent', fromMe: true } }

function confirmation(remoteJid: string, remoteJidAlt?: string, stanzaId = 'sent', fromMe = false) {
	return {
		key: { remoteJid, remoteJidAlt, fromMe },
		message: { extendedTextMessage: { text: 'Accepted', contextInfo: { stanzaId } } }
	}
}

test('matches direct chats using either address and ignores device suffixes', () => {
	assert.ok(confirmsSelection(sent, confirmation('100:5@s.whatsapp.net'), 'Accepted'))
	assert.ok(confirmsSelection(sent, confirmation(lid, pn), 'Accepted'))
	const withAlt = { key: { ...sent.key, remoteJidAlt: lid } }
	assert.ok(confirmsSelection(withAlt, confirmation(lid), 'Accepted'))
	assert.ok(confirmsSelection(withAlt, confirmation('100@hosted', lid), 'Accepted'))
})

test('rejects unrelated chats, self replies, missing IDs and incorrect quotes or text', () => {
	assert.equal(confirmsSelection(sent, confirmation('100@lid'), 'Accepted'), false)
	assert.equal(confirmsSelection(sent, confirmation(pn, undefined, 'sent', true), 'Accepted'), false)
	assert.equal(confirmsSelection(sent, confirmation(pn, undefined, 'other'), 'Accepted'), false)
	assert.equal(confirmsSelection(sent, confirmation(pn), 'Declined'), false)
	assert.equal(confirmsSelection({ key: { remoteJid: pn } }, confirmation(pn), 'Accepted'), false)
})

test('rejects group confirmations even if an alternate address matches', () => {
	const inGroup = { key: { ...sent.key, remoteJid: group } }
	assert.equal(confirmsSelection(inGroup, confirmation(group), 'Accepted'), false)
	assert.equal(confirmsSelection(sent, confirmation(group, pn), 'Accepted'), false)
})

test('quotes the original menu and sends the matching payload for each supported type', async () => {
	const calls: unknown[][] = []
	const sock = {
		sendMessage: async (...args: unknown[]) => {
			calls.push(args)
			return sent
		}
	}
	const key = { remoteJid: pn, id: 'menu' }
	const check = async (message: WAMessage['message'], expected: unknown) => {
		const menu = { key, message }
		assert.equal(await selectMenuOption(sock, menu, 'tea'), sent)
		assert.deepEqual(calls.splice(0), [[pn, expected, { quoted: menu }]])
	}
	const button = { buttonId: 'tea', buttonText: { displayText: 'Tea' } }
	const buttonReply = { id: 'tea', displayText: 'Tea', index: 1 }
	await check({ buttonsMessage: { buttons: [{}, button] } }, { type: 'plain', buttonReply })
	const sections = [{ rows: [{ rowId: 'tea', title: 'Tea' }] }]
	await check(
		{ listMessage: { sections } },
		{
			listReply: {
				title: 'Tea',
				listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
				singleSelectReply: { selectedRowId: 'tea' }
			}
		}
	)
	const nativeMenu = (name: string, params: unknown) => ({
		interactiveMessage: {
			nativeFlowMessage: { buttons: [{ name: 'cta_url' }, { name, buttonParamsJson: JSON.stringify(params) }] }
		}
	})
	await check(nativeMenu('quick_reply', { id: 'tea', display_text: 'Tea' }), { type: 'template', buttonReply })
	await check(nativeMenu('single_select', { sections: [{ rows: [{ id: 'tea', title: 'Tea' }] }] }), {
		nativeFlowResponse: { name: 'single_select', params: { id: 'tea' }, body: 'Tea' }
	})
	const duplicate = { key, message: { buttonsMessage: { buttons: [button, button] } } }
	assert.throws(() => selectMenuOption(sock, duplicate, 'tea'), /unique option ID/)
	assert.throws(() => selectMenuOption(sock, duplicate, 'missing'), /unique option ID/)
	assert.equal(calls.length, 0)
})
