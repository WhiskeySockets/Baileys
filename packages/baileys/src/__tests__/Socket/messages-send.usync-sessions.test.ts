import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { PossiblyExtendedCacheStore, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { BinaryNode, FullJid } from '../../WABinary'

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
const { contactHash } = await import('../../Socket/device-cache')
const { initAuthCreds, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidDecode } = await import('../../WABinary')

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
	sessionExists?: (jid: string) => boolean
	/** keeps what was read in memory, like most apps do */
	cacheKeys?: boolean
	/** the server reads the device lists at once, but its answer arrives after this */
	answerAfter?: () => Promise<void> | undefined
	userDevicesCache?: PossiblyExtendedCacheStore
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
		userDevicesCache: options.userDevicesCache,
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 1 },
		auth: { creds, keys: options.cacheKeys ? makeCacheableSignalKeyStore(keys, logger) : keys },
		makeSignalRepository: (auth, repoLogger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, repoLogger, pnFromLIDUSync),
			validateSession: async jid => ({ exists: options.sessionExists ? options.sessionExists(jid) : true })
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
			const answer = () => setImmediate(() => ws.emit(`TAG:${id}`, reply))
			const wait = options.answerAfter?.()
			if (wait) void wait.then(answer)
			else answer()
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
	it('saves the device list and pair together on a lookup queued after a transaction', async () => {
		const { sock, keys } = makeHarness()
		try {
			let start!: () => void
			const ready = new Promise<void>(resolve => (start = resolve))
			let lookup: Promise<unknown> | undefined
			await sock.authState.keys.transaction(async () => {
				lookup = ready.then(() => sock.getUSyncDevices([CONTACT_PN], false, false))
			}, 'app')
			start()
			await lookup
			expect(await keys.get('device-list', ['5511888888888'])).toEqual({ '5511888888888': ['0'] })
			expect(await keys.get('lid-mapping', ['5511888888888'])).toEqual({ '5511888888888': '222222222222222' })
		} finally {
			await sock.end(undefined)
		}
	})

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

	describe('a device notification', () => {
		const withDevice = (jid: string, device: number) => jid.replace('@', `:${device}@`)
		const cases: { group: string; asked: string; from: string; lid?: string; isKnown: boolean; isApplied: boolean }[] =
			[]
		for (const [group, asked] of [
			['a LID', CONTACT_LID],
			['a phone number', CONTACT_PN]
		] as const) {
			for (const isKnown of [true, false]) {
				cases.push(
					{ group, asked, from: CONTACT_PN, isKnown, isApplied: isKnown || asked === CONTACT_PN },
					{ group, asked, from: CONTACT_LID, isKnown, isApplied: isKnown || asked === CONTACT_LID },
					{ group, asked, from: CONTACT_PN, lid: CONTACT_LID, isKnown, isApplied: true }
				)
			}
		}

		it.each(cases)(
			'changes the devices cached under $group: from $from, lid $lid, known pair $isKnown',
			async ({ asked, from, lid, isKnown, isApplied }) => {
				const { sock, lookups, keyFetches } = makeHarness({ slots: [0, 4], includeMapping: false })
				try {
					if (isKnown) await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT_PN }])
					const devices = async () => (await sock.getUSyncDevices([asked], true, false)).map(d => d.jid)
					const before = [asked, withDevice(asked, 4)]
					expect(await devices()).toEqual(before)
					const [notify] = sock.ws.listeners('CB:notification')
					const change = (tag: string, device: number) =>
						notify!({
							tag: 'notification',
							attrs: { id: tag, from, type: 'devices', t: '1', ...(lid ? { lid } : {}) },
							content: [{ tag, attrs: {}, content: [{ tag: 'device', attrs: { jid: withDevice(from, device) } }] }]
						})

					await change('add', 7)
					expect(await devices()).toEqual(isApplied ? [...before, withDevice(asked, 7)] : before)
					await change('remove', 4)
					expect(await devices()).toEqual(isApplied ? [asked, withDevice(asked, 7)] : before)
					// removing the session of a phone number has always looked up its LID when that isn't known
					expect(lookups).toEqual(isKnown || lid || from === CONTACT_LID ? [[asked]] : [[asked], [CONTACT_PN]])
					expect(keyFetches).toEqual([])
				} finally {
					await sock.end(undefined)
				}
			}
		)

		const everyone = [CONTACT_PN, CONTACT_LID, OTHER_PN, OTHER_LID]
		/** a socket with the devices 0 and 4 cached for everyone, and what a notification changes in that */
		const withLists = async (
			rows: Record<string, string>,
			setup?: (keys: SignalKeyStore) => void,
			options: HarnessOptions = { includeMapping: false }
		) => {
			const harness = makeHarness({ ...options, cacheKeys: true })
			const { sock, keys } = harness
			await keys.set({ 'lid-mapping': rows })
			setup?.(keys)
			for (const jid of everyone) {
				const { user, server } = jidDecode(jid)!
				await sock.userDevicesCache.set(
					jid,
					[0, 4].map(device => ({ user, server, device }))
				)
			}

			const [notify] = sock.ws.listeners('CB:notification')
			return {
				...harness,
				notify: (tag: string, from: string, device: number, lid?: string) =>
					notify!({
						tag: 'notification',
						attrs: { id: tag, from, type: 'devices', t: '1', ...(lid ? { lid } : {}) },
						content: [{ tag, attrs: {}, content: [{ tag: 'device', attrs: { jid: withDevice(from, device) } }] }]
					}),
				changed: async () => {
					const lists: Record<string, (number | undefined)[]> = {}
					for (const jid of everyone) {
						const devices = ((await sock.userDevicesCache.get(jid)) as FullJid[]).map(d => d.device)
						if (devices.join() !== '0,4') lists[jid] = devices
					}

					return lists
				}
			}
		}

		// two pairs that share a user, with one row of the first
		const newLid = { '5511888888888': '444444444444444', '222222222222222_reverse': '5511888888888' }
		const newNumber = { '5511888888888': '222222222222222', '222222222222222_reverse': '5511777777777' }
		const oldRows = {
			'a number with a new LID': { ...newLid, '444444444444444_reverse': '5511888888888' },
			'a LID with a new number': { ...newNumber, '5511777777777': '222222222222222' }
		}
		it.each([
			['a number with a new LID', CONTACT_LID, [CONTACT_LID]],
			['a number with a new LID', CONTACT_PN, [CONTACT_PN, OTHER_LID]],
			['a number with a new LID', OTHER_LID, [CONTACT_PN, OTHER_LID]],
			['a LID with a new number', CONTACT_PN, [CONTACT_PN]],
			['a LID with a new number', CONTACT_LID, [CONTACT_LID, OTHER_PN]],
			['a LID with a new number', OTHER_PN, [CONTACT_LID, OTHER_PN]]
		] as const)('leaves out a saved pair that was replaced: %s, from %s', async (kind, from, changed) => {
			for (const [tag, device, devices] of [
				['remove', 4, [0]],
				['add', 7, [0, 4, 7]]
			] as const) {
				const client = await withLists(oldRows[kind])
				try {
					await client.notify(tag, from, device)
					expect(await client.changed()).toEqual(Object.fromEntries(changed.map(jid => [jid, devices])))
				} finally {
					await client.sock.end(undefined)
				}
			}
		})

		it('finds the new LID of a number while its device is removed', async () => {
			const lidByUserJid = { [CONTACT_PN]: OTHER_LID }
			const client = await withLists(oldRows['a LID with a new number'], undefined, { lidByUserJid })
			try {
				await client.notify('remove', CONTACT_PN, 4)
				await client.notify('add', CONTACT_PN, 7)
				expect(await client.changed()).toEqual({ [CONTACT_PN]: [0, 7], [OTHER_LID]: [0, 7] })
				expect(client.lookups).toEqual([[CONTACT_PN]])
			} finally {
				await client.sock.end(undefined)
			}
		})

		it.each([false, true])('goes by the LID in the notification, also when saving it fails: %s', async fails => {
			const rows = { '5511888888888': '222222222222222', '222222222222222_reverse': '5511888888888' }
			const client = await withLists(rows, keys => {
				const { set } = keys
				keys.set = async data => {
					if (fails && data['lid-mapping']) throw new Error('store is down')
					await set(data)
				}
			})
			try {
				await client.notify('add', CONTACT_PN, 7, OTHER_LID)
				expect(await client.changed()).toEqual({ [CONTACT_PN]: [0, 4, 7], [OTHER_LID]: [0, 4, 7] })
			} finally {
				await client.sock.end(undefined)
			}
		})

		it.each([CONTACT_PN, CONTACT_LID])('reads a pair from the store once, from %s', async from => {
			const reads: string[] = []
			const rows = { '5511888888888': '222222222222222', '222222222222222_reverse': '5511888888888' }
			const client = await withLists(rows, keys => {
				const { get } = keys
				keys.get = async (type, ids) => {
					if (type === 'lid-mapping') reads.push(...ids)
					return get(type, ids)
				}
			})
			try {
				await client.notify('add', from, 7)
				expect(reads.sort()).toEqual(['222222222222222_reverse', '5511888888888'])
				await client.notify('add', from, 8)
				expect(reads).toHaveLength(2)
				expect(await client.changed()).toEqual({ [CONTACT_PN]: [0, 4, 7, 8], [CONTACT_LID]: [0, 4, 7, 8] })
			} finally {
				await client.sock.end(undefined)
			}
		})

		it('uses the LID that is looked up to remove the session', async () => {
			const { sock, lookups } = makeHarness({ slots: [0, 4] })
			try {
				await sock.getUSyncDevices([CONTACT_LID], true, false)
				const [notify] = sock.ws.listeners('CB:notification')
				await notify!({
					tag: 'notification',
					attrs: { id: 'learned', from: CONTACT_PN, type: 'devices', t: '1' },
					content: [
						{ tag: 'remove', attrs: {}, content: [{ tag: 'device', attrs: { jid: withDevice(CONTACT_PN, 4) } }] }
					]
				})
				expect((await sock.getUSyncDevices([CONTACT_LID], true, false)).map(d => d.jid)).toEqual([CONTACT_LID])
				expect(lookups).toEqual([[CONTACT_LID], [CONTACT_PN]])
			} finally {
				await sock.end(undefined)
			}
		})

		/** a query for `asked` that the server answers with the devices 0 and 4, but only after `answer` is called */
		const withSlowQuery = async (
			asked: string[],
			isKnown: boolean,
			includeMapping = false,
			userDevicesCache?: PossiblyExtendedCacheStore
		) => {
			const slots = [0, 4]
			let answer!: () => void
			let wait: Promise<void> | undefined = new Promise<void>(resolve => (answer = resolve))
			const lidByUserJid = { [CONTACT_PN]: CONTACT_LID, [OTHER_PN]: OTHER_LID }
			const harness = makeHarness({ slots, includeMapping, lidByUserJid, answerAfter: () => wait, userDevicesCache })
			const { sock, lookups } = harness
			if (isKnown) await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT_PN }])
			const query = sock.getUSyncDevices(asked, true, false)
			while (!lookups.length) await new Promise(resolve => setImmediate(resolve))
			wait = undefined
			const [notify] = sock.ws.listeners('CB:notification')
			return {
				...harness,
				notify: async (from: string, content: BinaryNode[], devices: number[]) => {
					slots.splice(0, slots.length, ...devices)
					await notify!({ tag: 'notification', attrs: { id: 'later', from, type: 'devices', t: '1' }, content })
				},
				answer: () => {
					answer()
					return query
				},
				devices: async (jid: string) => (await sock.getUSyncDevices([jid], true, false)).map(d => d.device)
			}
		}

		const change = (tag: string, from: string, device: number): BinaryNode[] => [
			{ tag, attrs: {}, content: [{ tag: 'device', attrs: { jid: withDevice(from, device) } }] }
		]
		const both = [CONTACT_PN, CONTACT_LID]
		it.each(
			both.flatMap(asked =>
				both.flatMap(from => [
					{ asked, from, tag: 'add', content: change('add', from, 7), devices: [0, 4, 7] },
					{ asked, from, tag: 'remove', content: change('remove', from, 4), devices: [0] },
					{ asked, from, tag: 'update', content: change('update', from, 4), devices: [0] },
					{ asked, from, tag: 'empty update', content: [{ tag: 'update', attrs: {} }], devices: [0] }
				])
			)
		)('is not undone by the answer to an earlier query: $tag for $from, asked $asked', async test => {
			const client = await withSlowQuery([test.asked, OTHER_PN], true)
			try {
				await client.notify(test.from, test.content, test.devices)
				await client.answer()
				expect(await client.devices(test.asked)).toEqual(test.devices)
				// now it is cached, and the list of the other user always was
				expect(await client.devices(test.asked)).toEqual(test.devices)
				expect(await client.devices(OTHER_PN)).toEqual([0, 4])
				expect(client.lookups).toEqual([[test.asked, OTHER_PN], [test.asked]])
			} finally {
				await client.sock.end(undefined)
			}
		})

		it('does not save an empty list of changes in a cache of the app', async () => {
			const lists = new Map<string, unknown>()
			const cache: PossiblyExtendedCacheStore = {
				get: <T>(key: string) => lists.get(key) as T | undefined,
				set: (key, value) => void lists.set(key, value),
				del: key => void lists.delete(key),
				flushAll: () => lists.clear(),
				mset: async entries => {
					if (!entries.length) throw new Error('nothing to save')
					for (const { key, value } of entries) lists.set(key, value)
				}
			}
			const client = await withSlowQuery([CONTACT_PN], true, false, cache)
			try {
				await client.notify(CONTACT_PN, change('remove', CONTACT_PN, 4), [0])
				expect((await client.answer()).map(d => d.device)).toEqual([0, 4])
				expect(await client.devices(CONTACT_PN)).toEqual([0])
				expect(lists.size).toBe(1)
			} finally {
				await client.sock.end(undefined)
			}
		})

		it('is not undone when only the answer tells whose LID it named', async () => {
			const client = await withSlowQuery([CONTACT_PN, OTHER_PN], false, true)
			try {
				await client.notify(CONTACT_LID, change('remove', CONTACT_LID, 4), [0])
				await client.answer()
				expect(await client.devices(CONTACT_PN)).toEqual([0])
				expect(await client.devices(OTHER_PN)).toEqual([0, 4])
				expect(client.lookups).toEqual([[CONTACT_PN, OTHER_PN], [CONTACT_PN]])
			} finally {
				await client.sock.end(undefined)
			}
		})

		it('is not undone when it names the user by a hash', async () => {
			const client = await withSlowQuery([CONTACT_PN, OTHER_PN], false)
			try {
				const hash = contactHash(jidDecode(CONTACT_PN)!.user)
				await client.notify('s.whatsapp.net', [{ tag: 'update', attrs: { hash } }], [0])
				await client.answer()
				expect(await client.devices(CONTACT_PN)).toEqual([0])
				expect(await client.devices(OTHER_PN)).toEqual([0, 4])
				expect(client.lookups).toEqual([[CONTACT_PN, OTHER_PN], [CONTACT_PN]])
			} finally {
				await client.sock.end(undefined)
			}
		})

		it('adds a device once when it is named by both addresses, and keeps a hosted one hosted', async () => {
			const { sock, lookups } = makeHarness({ slots: [0], includeMapping: false })
			try {
				await sock.getUSyncDevices([CONTACT_PN, CONTACT_LID], false, false)
				const [notify] = sock.ws.listeners('CB:notification')
				const jids = [withDevice(CONTACT_PN, 7), withDevice(CONTACT_LID, 7), '5511888888888:99@hosted']
				await notify!({
					tag: 'notification',
					attrs: { id: 'both', from: CONTACT_PN, lid: CONTACT_LID, type: 'devices', t: '1' },
					content: [{ tag: 'add', attrs: {}, content: jids.map(jid => ({ tag: 'device', attrs: { jid } })) }]
				})
				const cached = async (jid: string) => (await sock.getUSyncDevices([jid], true, false)).map(d => d.jid)
				expect(await cached(CONTACT_PN)).toEqual([CONTACT_PN, jids[0], jids[2]])
				expect(await cached(CONTACT_LID)).toEqual([CONTACT_LID, jids[1], '222222222222222:99@hosted.lid'])
				expect(lookups).toHaveLength(1)
			} finally {
				await sock.end(undefined)
			}
		})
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
