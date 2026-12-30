import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: (data: Uint8Array) => void = () => {}
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.open = true
	}
	close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils')
const { decodeBinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } = await import('../../WABinary')

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

const pause = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (condition: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !condition(); await pause(5)) {
		if (Date.now() > deadline) throw new Error('waited too long')
	}
}

const makeKeys = (): SignalKeyStore => {
	const store: SignalDataSet = {}
	return {
		get: async (type, ids) => {
			const result: Record<string, unknown> = {}
			const bucket = store[type] as Record<string, unknown> | undefined
			if (bucket) {
				for (const id of ids) {
					if (bucket[id] !== undefined) result[id] = bucket[id]
				}
			}

			return result as never
		},
		set: async data => {
			for (const type in data) {
				const key = type as keyof SignalDataSet
				const bucket = (store[key] ??= {} as never) as Record<string, unknown>
				Object.assign(bucket, data[key])
			}
		}
	}
}

const makePropsChildren = (
	entries: Array<{ name?: string; config_code?: string; value?: string; config_value?: string }>
): BinaryNode[] =>
	entries.map(e => ({
		tag: 'prop',
		attrs: Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>
	}))

describe('fetchProps on login init', () => {
	let teardown: (() => void) | undefined

	afterEach(() => {
		teardown?.()
		teardown = undefined
	})

	// every value differs from its default, and the last of two entries wins
	it.each([
		[
			'codes',
			[
				{ config_code: '24941', config_value: '1' },
				{ config_code: '10518', config_value: '0' },
				{ config_code: '9666', config_value: 'false' },
				{ config_code: '14303', config_value: 'true' },
				{ config_code: '3639', config_value: '7' },
				{ config_code: '4746', config_value: 'true' },
				{ config_code: '4746', config_value: 'false' }
			]
		],
		[
			'names',
			[
				{ name: 'wa_nct_token_send_enabled', value: 'true' },
				{ name: 'privacy_token_sending_on_all_1_on_1_messages', value: 'false' },
				{ name: 'profile_scraping_privacy_token_in_photo_iq', value: 'false' },
				{ name: 'lid_trusted_token_issue_to_lid', value: 'true' },
				{ name: 'placeholder_message_resend_maximum_days_limit', value: '7' },
				{ name: 'username_contact_display', value: 'true' },
				{ name: 'username_contact_display', value: 'false' }
			]
		]
	])('populates serverProps and lastPropHash during login init from %s', async (format, entries) => {
		const creds = initAuthCreds()
		creds.me = { id: '15551234567:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test' }
		creds.registered = true
		creds.accountSyncCounter = 1
		creds.nextPreKeyId = 813

		if (format === 'names') creds.nctSalt = Buffer.from('present')
		const credsUpdates: Array<Partial<typeof creds>> = []
		let abtQueries = 0
		const collections: string[] = []

		const propsChildren: BinaryNode[] = []
		for (let i = 0; i < 200; i++) {
			propsChildren.push({ tag: 'prop', attrs: { name: `unused_prop_${i}`, value: `val_${i}` } })
		}

		propsChildren.push(...makePropsChildren(entries))

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: makeKeys() },
			fireInitQueries: true,
			syncFullHistory: false,
			shouldSyncHistoryMessage: () => false,
			markOnlineOnConnect: false
		})
		teardown = () => sock.end(undefined)

		sock.ev.on('creds.update', update => {
			credsUpdates.push(update)
		})

		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			void decodeSentFrame(data).then(node => {
				if (node.tag !== 'iq' || !node.attrs.id) return
				const id = node.attrs.id
				if (node.attrs.xmlns === 'encrypt' && getBinaryNodeChild(node, 'count')) {
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'result', id },
						content: [{ tag: 'count', attrs: { value: '800' } }]
					})
					return
				}

				if (node.attrs.xmlns === 'w:sync:app:state') {
					const collection = getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')
					const name = collection?.attrs.name ?? ''
					collections.push(name)
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'result', id },
						content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name } }] }]
					})
					return
				}

				if (node.attrs.xmlns === 'abt') {
					abtQueries++
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'result', id },
						content: [{ tag: 'props', attrs: { hash: 'hash-init-1' }, content: propsChildren }]
					})
					return
				}

				ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { from: S_WHATSAPP_NET, type: 'result', id },
					content: []
				})
			})
		}

		ws.emit('CB:success', {
			tag: 'success',
			attrs: { lid: '100000000000001:1@lid', t: '1700000000' }
		})

		await waitFor(() => abtQueries >= 1 && creds.lastPropHash === 'hash-init-1')

		if (format === 'codes') await waitFor(() => collections.length > 0)
		await pause()
		expect(collections).toEqual(format === 'codes' ? ['regular_high'] : [])
		expect(sock.serverProps.nctTokenSendEnabled).toBe(true)
		expect(sock.serverProps.privacyTokenOn1to1).toBe(false)
		expect(sock.serverProps.profilePicPrivacyToken).toBe(false)
		expect(sock.serverProps.lidTrustedTokenIssueToLid).toBe(true)
		expect(sock.serverProps.placeholderMessageResendMaxDays).toBe(7)
		expect(sock.serverProps.usernameContactDisplay).toBe(false)
		expect(credsUpdates.some(u => u.lastPropHash === 'hash-init-1')).toBe(true)
	})

	it('skips creds.update when lastPropHash is unchanged on reconnect', async () => {
		const creds = initAuthCreds()
		creds.me = { id: '15551234567:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test' }
		creds.registered = true
		creds.accountSyncCounter = 1
		creds.nextPreKeyId = 813
		creds.lastPropHash = 'hash-same-1'

		const credsUpdates: Array<Partial<typeof creds>> = []
		let abtQueries = 0
		const collections: string[] = []

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: makeKeys() },
			fireInitQueries: true,
			syncFullHistory: false,
			shouldSyncHistoryMessage: () => false,
			markOnlineOnConnect: false
		})
		teardown = () => sock.end(undefined)

		sock.ev.on('creds.update', update => credsUpdates.push(update))

		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			void decodeSentFrame(data).then(node => {
				if (node.tag !== 'iq' || !node.attrs.id) return
				const id = node.attrs.id
				if (node.attrs.xmlns === 'encrypt' && getBinaryNodeChild(node, 'count')) {
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'result', id },
						content: [{ tag: 'count', attrs: { value: '800' } }]
					})
					return
				}

				if (node.attrs.xmlns === 'w:sync:app:state') {
					const collection = getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')
					collections.push(collection?.attrs.name ?? '')
				}

				if (node.attrs.xmlns === 'abt') {
					abtQueries++
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'result', id },
						content: [{ tag: 'props', attrs: { hash: 'hash-same-1' }, content: [] }]
					})
					return
				}

				ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { from: S_WHATSAPP_NET, type: 'result', id },
					content: []
				})
			})
		}

		ws.emit('CB:success', {
			tag: 'success',
			attrs: { lid: '100000000000001:1@lid', t: '1700000000' }
		})

		await waitFor(() => abtQueries >= 1)
		await pause()
		expect(collections).toEqual([])
		expect(sock.serverProps.nctTokenSendEnabled).toBe(false)
		expect(credsUpdates.some(u => u.lastPropHash !== undefined)).toBe(false)
	})
})
