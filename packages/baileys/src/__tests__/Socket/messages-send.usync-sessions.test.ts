import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, hands every outgoing frame to `onSend` */
class FakeSocketClient extends AbstractSocketClient {
	onSend?: (frame: Uint8Array) => void
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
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
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CONTACT_PN = '5511888888888@s.whatsapp.net'
const CONTACT_LID = '222222222222222@lid'
const OTHER_PN = '5511777777777@s.whatsapp.net'
const OTHER_LID = '444444444444444@lid'

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode | undefined> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}
}

const makeMemoryKeys = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async values => {
			for (const [type, entries] of Object.entries(values)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(entries || {})) {
					if (value === null) delete data[type][id]
					else data[type][id] = value
				}
			}
		}
	}
}

type HarnessOptions = {
	/** device IDs the server lists for every user */
	slots?: number[]
	includeMapping?: boolean
	lidByUserJid?: Record<string, string>
	sessionExists?: (jid: string) => boolean | Promise<boolean>
}

/**
 * A socket whose server answers device USync queries with device slots and an optional LID for each contact,
 * and records every device lookup, prekey fetch (`<iq xmlns="encrypt">`) and warning log.
 */
const makeHarness = (options: HarnessOptions = {}) => {
	const { slots = [0], includeMapping = true } = options
	const keys = makeMemoryKeys()
	const lookups: string[][] = []
	const keyFetches: { jid: string; reason?: string }[][] = []
	const warningLogs: string[] = []
	const logger = P(
		{ level: 'warn' },
		{
			write(chunk: string) {
				warningLogs.push(chunk)
			}
		}
	)
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		auth: { creds, keys },
		makeSignalRepository: (auth, repoLogger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, repoLogger, pnFromLIDUSync),
			validateSession: async jid => ({ exists: options.sessionExists ? await options.sessionExists(jid) : true })
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	const respond = (node: BinaryNode) => {
		const { id } = node.attrs
		if (node.tag !== 'iq' || !id) return
		if (getBinaryNodeChild(node, 'usync')) {
			const users = getBinaryNodeChildren(getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list'), 'user')
			lookups.push(users.map(user => user.attrs.jid!))
			const reply: BinaryNode = {
				tag: 'iq',
				attrs: { id, type: 'result', from: 's.whatsapp.net' },
				content: [
					{
						tag: 'usync',
						attrs: {},
						content: [
							{
								tag: 'list',
								attrs: {},
								content: users.map((user): BinaryNode => {
									const userJid = user.attrs.jid!
									const lidVal = options.lidByUserJid?.[userJid] ?? CONTACT_LID
									return {
										tag: 'user',
										attrs: { jid: userJid },
										content: [
											{
												tag: 'devices',
												attrs: {},
												content: [
													{
														tag: 'device-list',
														attrs: {},
														content: slots.map(id => ({ tag: 'device', attrs: { id: String(id), 'key-index': '1' } }))
													}
												]
											},
											...(includeMapping ? [{ tag: 'lid', attrs: { val: lidVal } }] : [])
										]
									}
								})
							}
						]
					}
				]
			}
			setImmediate(() => ws.emit(`TAG:${id}`, reply))
		} else if (node.attrs.xmlns === 'encrypt') {
			const users = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
			keyFetches.push(users.map(user => ({ jid: user.attrs.jid!, reason: user.attrs.reason })))
			const reply: BinaryNode = {
				tag: 'iq',
				attrs: { id, type: 'result', from: 's.whatsapp.net' },
				content: [{ tag: 'list', attrs: {} }]
			}
			setImmediate(() => ws.emit(`TAG:${id}`, reply))
		}
	}

	ws.onSend = frame => {
		void decodeSentFrame(frame).then(node => node && respond(node))
	}

	return { sock, keyFetches, warningLogs, keys, lookups }
}

// a socket is built per test; give it room on a loaded machine
jest.setTimeout(60_000)

describe('getUSyncDevices session refresh', () => {
	it('forces a session refresh only the first time a LID is mapped', async () => {
		const { sock, keyFetches } = makeHarness()
		try {
			await sock.getUSyncDevices([CONTACT_PN], false, false)
			expect(keyFetches).toEqual([[{ jid: CONTACT_LID, reason: 'identity' }]])

			// The mapping is known now and the session is valid: nothing to fetch, nothing to replace
			await sock.getUSyncDevices([CONTACT_PN], false, false)
			await sock.getUSyncDevices([CONTACT_PN], false, false)
			expect(keyFetches).toHaveLength(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not force a refresh for a LID that was already mapped', async () => {
		const { sock, keyFetches } = makeHarness()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT_PN }])
			await sock.getUSyncDevices([CONTACT_PN], false, false)
			expect(keyFetches).toEqual([])
		} finally {
			await sock.end(undefined)
		}
	})

	it('forces a refresh when the LID mapped to a PN changed', async () => {
		const { sock, keyFetches } = makeHarness()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: '333333333333333@lid', pn: CONTACT_PN }])
			await sock.getUSyncDevices([CONTACT_PN], false, false)
			expect(keyFetches).toEqual([[{ jid: CONTACT_LID, reason: 'identity' }]])
			expect(await sock.signalRepository.lidMapping.getLIDForPN(CONTACT_PN, { useUSync: false })).toBe(CONTACT_LID)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not force a refresh or log invalid mappings on repeated device queries by LID', async () => {
		const { sock, keyFetches, warningLogs } = makeHarness()
		const storeSpy = jest.spyOn(sock.signalRepository.lidMapping, 'storeLIDPNMappings')
		try {
			await sock.getUSyncDevices([CONTACT_LID], false, false)
			await sock.getUSyncDevices([CONTACT_LID], false, false)
			expect(keyFetches).toEqual([])
			expect(storeSpy).not.toHaveBeenCalled()
			expect(warningLogs.some(log => log.includes('Invalid LID-PN mapping'))).toBe(false)
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not force a refresh on a device query by LID when the PN mapping is already known', async () => {
		const { sock, keyFetches, warningLogs } = makeHarness()
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT_PN }])
			await sock.getUSyncDevices([CONTACT_LID], false, false)
			expect(keyFetches).toEqual([])
			expect(warningLogs.some(log => log.includes('Invalid LID-PN mapping'))).toBe(false)
		} finally {
			await sock.end(undefined)
		}
	})

	it('creates a session without forcing an identity refresh when a device queried by LID has no session', async () => {
		const { sock, keyFetches, warningLogs } = makeHarness({
			sessionExists: () => false
		})
		try {
			await sock.getUSyncDevices([CONTACT_LID], false, false)
			expect(keyFetches).toEqual([[{ jid: CONTACT_LID, reason: undefined }]])
			expect(warningLogs.some(log => log.includes('Invalid LID-PN mapping'))).toBe(false)
		} finally {
			await sock.end(undefined)
		}
	})

	it('forces refresh only for newly mapped PNs in a mixed PN and LID device query', async () => {
		const { sock, keyFetches, warningLogs } = makeHarness({
			lidByUserJid: {
				[OTHER_PN]: OTHER_LID,
				[CONTACT_LID]: CONTACT_LID
			}
		})
		const storeSpy = jest.spyOn(sock.signalRepository.lidMapping, 'storeLIDPNMappings')
		try {
			await sock.getUSyncDevices([OTHER_PN, CONTACT_LID], false, false)
			expect(keyFetches).toEqual([[{ jid: OTHER_LID, reason: 'identity' }]])
			expect(storeSpy).toHaveBeenCalledWith([{ lid: OTHER_LID, pn: OTHER_PN }])
			expect(warningLogs.some(log => log.includes('Invalid LID-PN mapping'))).toBe(false)
		} finally {
			await sock.end(undefined)
		}
	})
})

describe('device roster identity', () => {
	const pn = '5511999999999@s.whatsapp.net'
	const lid = '5511999999999@lid'
	it.each([
		[lid, pn],
		[pn, lid]
	])('fetches %s and %s independently', async (first, second) => {
		const { sock, lookups } = makeHarness({ slots: [0, 4], includeMapping: false })
		try {
			const initial = await sock.getUSyncDevices([first], true, false)
			const next = await sock.getUSyncDevices([second], true, false)
			expect(lookups).toEqual([[first], [second]])
			expect(initial.map(d => d.jid)).toEqual(first === pn ? [pn] : [lid, '5511999999999:4@lid'])
			expect(next.map(d => d.jid)).toEqual(second === pn ? [pn] : [lid, '5511999999999:4@lid'])
		} finally {
			await sock.end(undefined)
		}
	})

	it('keeps a mixed USync response separate on cache hits, including hosted devices', async () => {
		const { sock, lookups, keys } = makeHarness({ slots: [0, 4, 99], includeMapping: false })
		try {
			await sock.getUSyncDevices([pn, lid], false, false)
			expect((await sock.getUSyncDevices([pn], true, false)).map(d => d.jid)).toEqual([pn, '5511999999999:99@hosted'])
			expect((await sock.getUSyncDevices([lid], true, false)).map(d => d.jid)).toEqual([
				lid,
				'5511999999999:4@lid',
				'5511999999999:99@hosted.lid'
			])
			expect(lookups).toHaveLength(1)
			expect(await keys.get('device-list', ['5511999999999'])).toEqual({ '5511999999999': ['0', '99'] })
		} finally {
			await sock.end(undefined)
		}
	})

	it('ignores legacy keys and refreshes an inconsistent roster as a whole', async () => {
		const { sock, lookups } = makeHarness({ slots: [0], includeMapping: false })
		try {
			const wrong = { user: '5511999999999', server: 'lid' as const, device: 4 }
			await sock.userDevicesCache.set('5511999999999', [wrong])
			await sock.userDevicesCache.set(pn, [{ ...wrong, server: 's.whatsapp.net' }, wrong])
			expect((await sock.getUSyncDevices([pn], true, false)).map(d => d.jid)).toEqual([pn])
			expect(lookups).toEqual([[pn]])
		} finally {
			await sock.end(undefined)
		}
	})

	it('preserves the phone inventory when refreshing the sending LID', async () => {
		const { sock, keys } = makeHarness({ slots: [0, 4], includeMapping: false })
		try {
			const user = '123456789012345'
			await keys.set({ 'device-list': { [user]: ['0', '4'] } })
			expect((await sock.getUSyncDevices([user + '@lid'], false, false)).map(d => d.device)).toEqual([0])
			expect(await keys.get('device-list', [user])).toEqual({ [user]: ['0', '4'] })
		} finally {
			await sock.end(undefined)
		}
	})

	it('applies device notifications only to the matching account roster', async () => {
		const { sock, lookups } = makeHarness({ slots: [0], includeMapping: false })
		try {
			await sock.getUSyncDevices([pn, lid], false, false)
			const [notify] = sock.ws.listeners('CB:notification')
			if (!notify) throw new Error('Missing notification handler')
			const change = async (tag: string) => {
				await notify({
					tag: 'notification',
					attrs: { id: tag, from: lid, type: 'devices', t: '1' },
					content: [{ tag, attrs: {}, content: [{ tag: 'device', attrs: { jid: '5511999999999:2@lid' } }] }]
				})
				expect((await sock.getUSyncDevices([pn], true, false)).map(d => d.jid)).toEqual([pn])
			}

			await change('add')
			expect((await sock.getUSyncDevices([lid], true, false)).map(d => d.device)).toEqual([0, 2])
			await change('remove')
			expect((await sock.getUSyncDevices([lid], true, false)).map(d => d.device)).toEqual([0])
			await change('update')
			expect(lookups).toEqual([[pn, lid]])
			await sock.getUSyncDevices([lid], true, false)
			expect(lookups).toEqual([[pn, lid], [lid]])
		} finally {
			await sock.end(undefined)
		}
	})
})

describe('assertSessions', () => {
	it('asks for the keys of a phone number whose LID is unknown', async () => {
		const { sock, keyFetches } = makeHarness({ includeMapping: false, sessionExists: () => false })
		const device = CONTACT_PN.replace('@', ':3@')
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: OTHER_LID, pn: OTHER_PN }])
			await sock.assertSessions([OTHER_PN, CONTACT_PN, device])
			expect(keyFetches.map(users => users.map(({ jid }) => jid))).toEqual([[OTHER_LID, CONTACT_PN, device]])
		} finally {
			await sock.end(undefined)
		}
	})

	it('asks for the LID a lookup finds', async () => {
		const { sock, keyFetches } = makeHarness({ sessionExists: () => false })
		try {
			await sock.assertSessions([CONTACT_PN.replace('@', ':3@')])
			expect(keyFetches.map(users => users.map(({ jid }) => jid))).toEqual([[CONTACT_LID.replace('@', ':3@')]])
		} finally {
			await sock.end(undefined)
		}
	})
})

describe('assertSessions', () => {
	const devices = Array.from({ length: 60 }, (_, id) => CONTACT_LID.replace('@', `:${id + 1}@`))

	it('looks for the sessions of several devices at the same time, but not for all of a long list', async () => {
		let running = 0
		let most = 0
		const { sock, keyFetches } = makeHarness({
			sessionExists: async () => {
				most = Math.max(most, ++running)
				await new Promise(resolve => setImmediate(resolve))
				running--
				return true
			}
		})
		try {
			expect(await sock.assertSessions(devices.slice(0, 3))).toBe(false)
			expect(most).toBe(3)

			expect(await sock.assertSessions(devices)).toBe(false)
			expect(most).toBe(25)
			expect(keyFetches).toEqual([])

			most = 0
			await sock.authState.keys.transaction(() => sock.assertSessions(devices.slice(0, 3)), 'test')
			expect(most).toBe(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('asks once for the keys of the devices without a session, in the order they were given', async () => {
		const missing = [devices[0]!, devices[2]!, devices[3]!]
		const { sock, keyFetches } = makeHarness({
			// the later a device comes, the sooner its answer is there
			sessionExists: async jid => {
				for (let turns = 5 - devices.indexOf(jid); turns > 0; turns--) {
					await new Promise(resolve => setImmediate(resolve))
				}

				return !missing.includes(jid)
			}
		})
		try {
			await sock.assertSessions([...devices.slice(0, 5), devices[0]!]).catch(() => {})
			expect(keyFetches.map(users => users.map(({ jid }) => jid))).toEqual([missing])
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not look for sessions when new ones are forced', async () => {
		const sessionExists = jest.fn(() => true)
		const { sock, keyFetches } = makeHarness({ sessionExists })
		try {
			await sock.assertSessions(devices.slice(0, 2), true).catch(() => {})
			expect(sessionExists).not.toHaveBeenCalled()
			expect(keyFetches.map(users => users.map(({ jid }) => jid))).toEqual([devices.slice(0, 2)])
		} finally {
			await sock.end(undefined)
		}
	})
})
