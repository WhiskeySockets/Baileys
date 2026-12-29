import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LidLayout, SignalDataTypeMap, SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** Never connects, and hands every outgoing frame to `onSend` */
class FakeSocketClient extends AbstractSocketClient {
	onSend?: (frame: Uint8Array) => void
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	close() {
		this.isOpen = false
		this.isClosed = true
	}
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
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey, signedKeyPair } = await import('../../Utils/crypto')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const logger = P({ level: 'silent' })
const ME_LID = '100000000000001:4@lid'

const pnOf = (person: number, device = 0) => `${5511000000000 + person}${device ? `:${device}` : ''}@s.whatsapp.net`
const lidUserOf = (person: number) => String(200000000000000 + person)
const lidOf = (person: number, device = 0) => `${lidUserOf(person)}${device ? `:${device}` : ''}@lid`
const rowOf = (person: number, device = 0) => `${lidUserOf(person)}_1.${device}`
const range = (length: number) => Array.from({ length }, (_, i) => i)

type Rows = Record<string, Record<string, unknown>>

const pickRows = <T extends keyof SignalDataTypeMap>(rows: Rows, type: T, ids: string[]) => {
	const found: { [id: string]: SignalDataTypeMap[T] } = {}
	for (const id of ids) {
		const value = rows[type]?.[id]
		if (value !== undefined) found[id] = value as SignalDataTypeMap[T]
	}

	return found
}

const saveRows = (rows: Rows, data: object) => {
	for (const [type, entries] of Object.entries(data)) {
		const all = (rows[type] ??= {})
		for (const [id, value] of Object.entries(entries ?? {})) {
			if (value === null) delete all[id]
			else all[id] = value
		}
	}
}

/** A session that works. Which device it is with makes no difference to the check. */
const makeSession = async () => {
	const rows: Rows = {}
	const store = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => pickRows(rows, type, ids),
		set: async (data: object) => saveRows(rows, data)
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	const identity = Curve.generateKeyPair()
	const { keyId, keyPair, signature } = signedKeyPair(identity, 1)
	await makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger).injectE2ESession({
		jid: lidOf(0),
		session: {
			registrationId: 1,
			identityKey: generateSignalPubKey(identity.public),
			signedPreKey: { keyId, publicKey: generateSignalPubKey(keyPair.public), signature },
			preKey: { keyId: 1, publicKey: generateSignalPubKey(Curve.generateKeyPair().public) }
		}
	})
	return rows.session![rowOf(0)]
}

const session = await makeSession()

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode | undefined> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}
}

type Options = {
	/** the rows that are there at the start */
	sessions?: string[]
	/** the people whose LID the server knows */
	hasLid?: (person: number) => boolean
	/** how many lookups of LIDs the server refuses first */
	refusedLookups?: number
	/** runs for every read of sessions */
	onRead?: (ids: string[]) => unknown
	/** runs for every read of LIDs */
	onLidRead?: (ids: string[]) => unknown
	/** of a database */
	lidLayout?: LidLayout
	config?: Partial<SocketConfig>
}

/** A socket with the normal repository, and a server and a key store that count what they are asked for */
const makeHarness = async ({
	sessions = [],
	hasLid = () => true,
	refusedLookups = 0,
	onRead,
	onLidRead,
	lidLayout,
	config
}: Options = {}) => {
	const rows: Rows = { session: Object.fromEntries(sessions.map(id => [id, session])) }
	const reads: string[][] = []
	const lidReads: string[][] = []
	const saves: string[] = []
	const lookups: string[][] = []
	const keysAskedFor: string[][] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		auth: {
			creds: { ...initAuthCreds(), me: { id: '5511999999999:4@s.whatsapp.net', lid: ME_LID, name: 'Me' } },
			keys: {
				...(lidLayout ? { lidLayout } : {}),
				get: async (type, ids) => {
					if (type === 'lid-mapping') {
						lidReads.push([...ids])
						await onLidRead?.(ids)
					}

					if (type === 'session') {
						reads.push([...ids])
						await onRead?.(ids)
					}

					return pickRows(rows, type, ids)
				},
				set: async data => {
					saves.push(...Object.keys(data))
					saveRows(rows, data)
				}
			}
		},
		...config
	})
	const ws = sock.ws as unknown as FakeSocketClient

	ws.onSend = async frame => {
		const node = await decodeSentFrame(frame)
		const id = node?.attrs.id
		if (node?.tag !== 'iq' || !id) return
		let content: BinaryNode[]
		let type = 'result'
		if (node.attrs.xmlns === 'usync') {
			const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
			const jids = getBinaryNodeChildren(list, 'user').map(user => user.attrs.jid!)
			lookups.push(jids)
			const users = jids.map((jid): BinaryNode => {
				const person = parseInt(jid) - 5511000000000
				return {
					tag: 'user',
					attrs: { jid },
					content: hasLid(person) ? [{ tag: 'lid', attrs: { val: lidOf(person) } }] : []
				}
			})
			content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
			if (lookups.length <= refusedLookups) {
				type = 'error'
				content = [{ tag: 'error', attrs: { code: '500', text: 'internal-server-error' } }]
			}
		} else if (node.attrs.xmlns === 'encrypt' && getBinaryNodeChild(node, 'key')) {
			keysAskedFor.push(getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user').map(user => user.attrs.jid!))
			content = [{ tag: 'list', attrs: {} }]
		} else {
			return
		}

		setImmediate(() => ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type, from: 's.whatsapp.net' }, content }))
	}

	return { sock, rows, reads, lidReads, saves, lookups, keysAskedFor }
}

type Harness = Awaited<ReturnType<typeof makeHarness>>

/** keeps the thread busy, as a large read of SQLite does */
const work = (ms: number) => {
	const end = performance.now() + ms
	while (performance.now() < end);
}

const pass = async (turns: number) => {
	for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
}

// a socket is built per test; give it room on a loaded machine
jest.setTimeout(60_000)

describe('the check for sessions before a message', () => {
	const open: Harness['sock'][] = []
	const start = async (options?: Options) => {
		const harness = await makeHarness(options)
		open.push(harness.sock)
		return harness
	}

	afterEach(async () => {
		for (const sock of open.splice(0)) await sock.end(undefined)
		// the last reads count until other work had its turn
		await pass(3)
	})

	/** three devices of each person, by phone number */
	const devices = (people: number) => range(people).flatMap(person => [0, 1, 2].map(device => pnOf(person, device)))

	it('looks up the LIDs of all devices together, and then reads their sessions together', async () => {
		const missing = [rowOf(1, 2), rowOf(4)]
		const all = range(10).flatMap(person => [0, 1, 2].map(device => rowOf(person, device)))
		const { sock, reads, lookups, keysAskedFor } = await start({ sessions: all.filter(id => !missing.includes(id)) })
		await sock.assertSessions(devices(10))
		expect(lookups).toEqual([range(10).map(person => pnOf(person))])
		expect(reads).toEqual([all])
		expect(keysAskedFor).toEqual([[lidOf(1, 2), lidOf(4)]])
	})

	it('asks WhatsApp only once about a person without a LID', async () => {
		const { sock, reads, lookups, keysAskedFor } = await start({ hasLid: person => person !== 1 })
		await sock.assertSessions(devices(2))
		expect(lookups).toEqual([[pnOf(0), pnOf(1)]])
		expect(reads).toEqual([
			[rowOf(0), rowOf(0, 1), rowOf(0, 2), '5511000000001.0', '5511000000001.1', '5511000000001.2']
		])
		expect(keysAskedFor).toEqual([[lidOf(0), lidOf(0, 1), lidOf(0, 2), pnOf(1), pnOf(1, 1), pnOf(1, 2)]])
	})

	it('finds the session of a person without a LID, and of a hosted device', async () => {
		const sessions = ['5511000000001.1', `${lidUserOf(0)}_129.99`]
		const { sock, keysAskedFor } = await start({ sessions, hasLid: person => person !== 1 })
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidOf(0), pn: pnOf(0) }])
		expect(await sock.assertSessions([pnOf(1, 1), pnOf(0, 99).replace('s.whatsapp.net', 'hosted')])).toBe(false)
		expect(keysAskedFor).toEqual([])
	})

	it('tells a hosted device from a normal one with the same number', async () => {
		const hosted = pnOf(0, 5).replace('s.whatsapp.net', 'hosted')
		// the server knows person 1, the LID of person 0 is stored already
		const { sock, reads, keysAskedFor } = await start({ sessions: [`${lidUserOf(0)}_129.5`] })
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidOf(0), pn: pnOf(0) }])
		await sock.assertSessions([pnOf(0, 5), hosted, pnOf(1, 5), pnOf(1, 99).replace('s.whatsapp.net', 'hosted')])
		expect(reads).toEqual([[rowOf(0, 5), `${lidUserOf(0)}_129.5`, rowOf(1, 5), `${lidUserOf(1)}_129.99`]])
		expect(keysAskedFor).toEqual([[lidOf(0, 5), lidOf(1, 5), lidOf(1, 99).replace('lid', 'hosted.lid')]])
	})

	it('uses the current mapping when it asks for keys', async () => {
		const mapTo = (person: number, lid: number) =>
			sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidOf(lid), pn: pnOf(person) }])
		let changed: Promise<unknown> | undefined
		const { sock, lidReads, keysAskedFor } = await start({
			hasLid: person => person !== 1,
			onRead: () => (changed ??= Promise.all([mapTo(0, 7), mapTo(1, 8)]))
		})
		await mapTo(0, 0)
		await mapTo(2, 2)
		// the session store answers after the change is saved
		const { keys } = sock.authState
		const get = keys.get.bind(keys)
		jest.spyOn(keys, 'get').mockImplementation(async (type, ids) => {
			const found = await get(type, ids)
			if (type === 'session') await changed
			return found
		})
		lidReads.length = 0
		await sock.assertSessions([pnOf(0, 3), pnOf(1), pnOf(2)])
		expect(keysAskedFor).toEqual([[lidOf(7, 3), lidOf(8), lidOf(2)]])
	})

	it('does not read the LIDs of known people from the key store again to ask for keys', async () => {
		const { sock, lidReads, lookups, keysAskedFor } = await start()
		await sock.signalRepository.lidMapping.storeLIDPNMappings(range(3).map(i => ({ lid: lidOf(i), pn: pnOf(i) })))
		lidReads.length = 0
		await sock.assertSessions(devices(3))
		expect(keysAskedFor[0]).toHaveLength(9)
		expect(lidReads).toEqual([])
		expect(lookups).toEqual([])
	})

	it('finds the sessions of known people when WhatsApp refuses the lookup of others', async () => {
		const { sock, lookups, keysAskedFor } = await start({ sessions: [rowOf(0)], refusedLookups: 1 })
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidOf(0), pn: pnOf(0) }])
		await sock.assertSessions([pnOf(0), pnOf(1)])
		expect(lookups).toEqual([[pnOf(1)], [pnOf(1)]])
		expect(keysAskedFor).toEqual([[lidOf(1)]])
	})

	it('uses the session of a phone number when a lookup fails only once', async () => {
		const { sock, reads, lookups, keysAskedFor } = await start({
			sessions: ['5511000000000.0'],
			hasLid: () => false,
			refusedLookups: 1
		})
		expect(await sock.assertSessions([pnOf(0)])).toBe(false)
		expect(lookups).toEqual([[pnOf(0)], [pnOf(0)]])
		expect(reads).toEqual([['5511000000000.0']])
		expect(keysAskedFor).toEqual([])
	})

	it('finds the sessions in a key store that refuses to read many LIDs or sessions at once', async () => {
		const refuse = (ids: string[]) => {
			if (ids.length > 50) throw new Error('too many ids')
		}

		const { sock, rows, lookups, keysAskedFor } = await start({
			sessions: range(60).map(person => rowOf(person)),
			onRead: refuse,
			onLidRead: refuse
		})
		rows['lid-mapping'] = Object.fromEntries(range(60).map(person => [pnOf(person).split('@')[0]!, lidUserOf(person)]))
		expect(await sock.assertSessions(range(60).map(person => pnOf(person)))).toBe(false)
		expect(lookups).toEqual([])
		expect(keysAskedFor).toEqual([])
	})

	it('never reads an empty list', async () => {
		const { sock, reads, lidReads } = await start({ refusedLookups: 9 })
		await sock.assertSessions([pnOf(0)]).catch(() => {})
		await sock.assertSessions([]).catch(() => {})
		expect([...reads, ...lidReads].filter(ids => !ids.length)).toEqual([])
	})

	it('fails like before when WhatsApp refuses every lookup', async () => {
		const { sock, lookups, keysAskedFor } = await start({ refusedLookups: 9 })
		await expect(sock.assertSessions([pnOf(0), pnOf(0, 1), pnOf(1)])).rejects.toThrow('internal-server-error')
		expect(lookups).toHaveLength(2)
		expect(keysAskedFor).toEqual([])
	})

	it('finds the other sessions when one cannot be read', async () => {
		const lids = range(5).map(person => lidOf(person))
		const { sock, rows, keysAskedFor } = await start({
			sessions: [0, 1, 3, 4].map(person => rowOf(person)),
			onRead: ids => {
				if (ids.includes(rowOf(3))) throw new Error('broken file')
			}
		})
		rows.session![rowOf(1)] = Buffer.from('not a session')
		await sock.assertSessions(lids)
		expect(keysAskedFor).toEqual([[lidOf(1), lidOf(2), lidOf(3)]])
	})

	it('reads a long list in parts and lets other work run in between', async () => {
		const turns: number[] = []
		const { sock, reads, keysAskedFor } = await start({
			sessions: range(600).map(person => rowOf(person)),
			onRead: () => {
				setTimeout(() => turns.push(reads.length), 0)
				work(10)
			}
		})
		expect(await sock.assertSessions(range(600).map(person => lidOf(person)))).toBe(false)
		expect(reads.map(ids => ids.length)).toEqual([250, 250, 100])
		expect(reads.flat()).toEqual(range(600).map(person => rowOf(person)))
		// before the second read
		expect(turns[0]).toBe(1)
		expect(keysAskedFor).toEqual([])
	})

	it('takes turns with other connections that check many sessions at the same moment', async () => {
		const running: string[] = []
		const turns: number[] = []
		let reads = 0
		const onRead = () => {
			reads++
			setTimeout(() => turns.push(reads), 0)
			work(5)
		}

		const sessions = range(148).map(person => rowOf(person))
		const socks = await Promise.all(range(5).map(() => start({ sessions, onRead })))
		const lids = range(148).map(person => lidOf(person))
		await Promise.all(
			socks.map(async ({ sock }, index) => {
				expect(await sock.assertSessions(lids)).toBe(false)
				running.push(`socket ${index}`)
			})
		)
		expect(running).toEqual(range(5).map(index => `socket ${index}`))
		// two don't fit at once
		expect(turns[0]).toBe(1)
	})

	it('does not pause when it is quick', async () => {
		const sessions = range(3).map(person => rowOf(person))
		const { sock } = await start({ sessions })
		let turns = 0
		const timer = setImmediate(() => turns++)
		await sock.assertSessions(range(3).map(person => lidOf(person)))
		expect(turns).toBe(0)
		clearImmediate(timer)
	})

	it.each(['end', 'destroy', 'logout'] as const)('stops when the app calls %s() in a pause', async way => {
		const { sock, reads, saves } = await start({
			sessions: range(1000).map(person => rowOf(person)),
			onRead: () => work(10)
		})
		const lids = range(1000).map(person => lidOf(person))
		const outcome = (task: Promise<unknown>) =>
			task.then(
				() => 'done',
				(error: Error) => error.message
			)
		const checks = [outcome(sock.assertSessions(lids))]
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(reads).toHaveLength(1)
		const ended = sock[way](undefined)
		saves.length = 0
		expect(await Promise.all(checks)).toEqual(['Connection Closed'])
		await ended
		await pass(20)
		expect(reads).toHaveLength(1)
		expect(saves.filter(type => type === 'session' || type === 'device-list')).toEqual([])
	})

	it.each(['LID', 'session'])('stops when the connection ends during a slow read of a %s', async kind => {
		const { sock, reads, lidReads } = await start({ sessions: range(600).map(person => rowOf(person)) })
		const { keys } = sock.authState
		const get = keys.get.bind(keys)
		let ended: Promise<unknown> | undefined
		jest.spyOn(keys, 'get').mockImplementation(async (type, ids) => {
			const found = await get(type, ids)
			if (type === (kind === 'LID' ? 'lid-mapping' : 'session')) {
				ended ??= sock.end(undefined)
				// longer than a read counts for the limit, so the next one doesn't have to wait
				await new Promise(resolve => setTimeout(resolve, 150))
			}

			return found
		})
		const jids = range(600).map(person => (kind === 'LID' ? pnOf(person) : lidOf(person)))
		await expect(sock.assertSessions(jids)).rejects.toThrow('Connection Closed')
		await ended
		expect(reads).toHaveLength(kind === 'LID' ? 0 : 1)
		expect(lidReads.length).toBeLessThanOrEqual(1)
	})

	it('reads no session when the connection ends while it looks for numbers in a database', async () => {
		let ended: Promise<unknown> | undefined
		const { sock, reads } = await start({
			sessions: [rowOf(1)],
			// someone else still has a session under the number
			lidLayout: { sessions: new Map([['5511000000099', new Set(['0'])]]), senderKeys: new Set() },
			onLidRead: async ids => {
				if (!ids.some(id => id.endsWith('_reverse'))) return
				ended ??= sock.end(undefined)
				await pass(5)
			}
		})
		await expect(sock.assertSessions([lidOf(1)])).rejects.toThrow('Connection Closed')
		expect(ended).toBeDefined()
		await ended
		expect(reads).toEqual([])
	})

	/** a database where the sessions of some people are still under their number, although their LID is known */
	const sessionsUnderNumbers = (people: number[]) => {
		const numbers = people.map(person => pnOf(person).split('@')[0]!)
		const pairs = people.flatMap((person, i): [string, string][] => [
			[numbers[i]!, lidUserOf(person)],
			[`${lidUserOf(person)}_reverse`, numbers[i]!]
		])
		return {
			sessions: numbers.map(number => `${number}.0`),
			lidLayout: { sessions: new Map(numbers.map(number => [number, new Set(['0'])])), senderKeys: new Set<string>() },
			pairs: Object.fromEntries(pairs)
		}
	}

	it('finds sessions under numbers in a database that refuses to read many LIDs at once', async () => {
		const { pairs, ...stored } = sessionsUnderNumbers([1, 2, 3])
		const { sock, rows, keysAskedFor, lidReads } = await start({
			...stored,
			onLidRead: ids => {
				if (ids.length > 1) throw new Error('too many ids')
			}
		})
		rows['lid-mapping'] = pairs
		expect(await sock.assertSessions([lidOf(1), lidOf(2), lidOf(3)])).toBe(false)
		expect(keysAskedFor).toEqual([])
		expect(Object.keys(rows.session!).sort()).toEqual([rowOf(1), rowOf(2), rowOf(3)].sort())
		expect(lidReads.filter(ids => ids.length > 1)).toHaveLength(1)
	})

	it('reads and saves nothing for numbers in a database once the socket has ended during the read for a LID', async () => {
		const { pairs, ...stored } = sessionsUnderNumbers([1, 2])
		let atEnd: number[] | undefined
		const { sock, rows, reads, lidReads, saves } = await start({
			...stored,
			sessions: [...stored.sessions, rowOf(3)],
			// so each number is checked alone, after the LID
			onLidRead: ids => {
				if (ids.length > 1) throw new Error('too many ids')
			},
			onRead: async () => {
				if (atEnd) return
				await sock.end(undefined)
				atEnd = counts()
			}
		})
		const counts = () => [reads, lidReads, saves].map(({ length }) => length)
		rows['lid-mapping'] = pairs
		await expect(sock.assertSessions([pnOf(1), pnOf(2), lidOf(3)])).rejects.toThrow('Connection Closed')
		await pass(5)
		expect(reads).toEqual([[rowOf(3)]])
		expect(counts()).toEqual(atEnd)
		expect(Object.keys(rows.session!).sort()).toEqual([...stored.sessions, rowOf(3)].sort())
	})

	it('does not begin to move a session to the LID when the connection ends just before', async () => {
		const { pairs, ...stored } = sessionsUnderNumbers([1])
		let ended: Promise<unknown> | undefined
		const { sock, rows, reads, saves } = await start({
			...stored,
			onLidRead: async ids => {
				// the last look at the pair before the move
				if (ids.some(id => id.endsWith('_reverse'))) return
				ended ??= sock.end(undefined)
				await pass(5)
			}
		})
		rows['lid-mapping'] = pairs
		await expect(sock.assertSessions([lidOf(1)])).rejects.toThrow('Connection Closed')
		expect(ended).toBeDefined()
		await ended
		expect(reads).toEqual([])
		expect(saves).not.toContain('session')
		expect(Object.keys(rows.session!)).toEqual(stored.sessions)
	})

	it('does not look up LIDs again when the connection ends during the last read', async () => {
		let ended: Promise<unknown> | undefined
		const { sock, lidReads } = await start({
			hasLid: () => false,
			onRead: () => (ended = sock.end(undefined))
		})
		await expect(sock.assertSessions([pnOf(0)])).rejects.toThrow('Connection Closed')
		await ended
		expect(lidReads).toHaveLength(1)
	})

	it('stops when a connection that opened during the check ends', async () => {
		const { sock, reads } = await start({
			sessions: range(300).map(person => rowOf(person)),
			onRead: () => {
				ws.isOpen = true
				void sock.end(undefined)
			}
		})
		const ws = sock.ws as unknown as FakeSocketClient
		ws.isOpen = false
		await expect(sock.assertSessions(range(300).map(person => lidOf(person)))).rejects.toThrow('Connection Closed')
		expect(reads).toHaveLength(1)
	})

	it('stops when the connection ends while it looks up the current mapping', async () => {
		const { sock, lidReads } = await start({
			hasLid: () => false,
			onLidRead: () => {
				// two for the check itself, one for each part
				if (lidReads.length === 3) void sock.end(undefined)
			}
		})
		await expect(sock.assertSessions(range(300).map(person => pnOf(person)))).rejects.toThrow('Connection Closed')
		expect(lidReads).toHaveLength(3)
	})

	it.each([
		['the LID', 1],
		['the first number', 2]
	])('checks no other number when the connection ends during the read for %s', async (_, last) => {
		let ended: Promise<unknown> | undefined
		const { sock, rows, reads, lidReads, saves } = await start({
			sessions: [rowOf(1), rowOf(2), rowOf(3)],
			// so each number is checked alone, after the LID
			onLidRead: ids => {
				if (ids.length > 1) throw new Error('too many ids')
			},
			onRead: () => {
				if (reads.length === last) ended = sock.end(undefined)
			}
		})
		rows['lid-mapping'] = Object.fromEntries([1, 2].map(person => [pnOf(person).split('@')[0]!, lidUserOf(person)]))
		await expect(sock.assertSessions([pnOf(1), pnOf(2), lidOf(3)])).rejects.toThrow('Connection Closed')
		expect(ended).toBeDefined()
		await ended
		await pass(5)
		expect(reads).toEqual([[rowOf(3)], [rowOf(1)]].slice(0, last))
		expect(lidReads.filter(ids => ids.length === 1)).toHaveLength(last - 1)
		expect(saves).not.toContain('session')
	})

	it('does not read the sessions one by one when the connection ended', async () => {
		const { sock, reads } = await start({
			onRead: () => {
				void sock.end(undefined)
				throw new Error('the database is closed')
			}
		})
		await expect(sock.assertSessions(range(20).map(person => lidOf(person)))).rejects.toThrow('Connection Closed')
		expect(reads).toHaveLength(1)
	})

	it('finds the sessions before the app has connected', async () => {
		const { sock, reads } = await start({ sessions: range(300).map(person => rowOf(person)) })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.isOpen = false
		expect(await sock.assertSessions(range(300).map(person => lidOf(person)))).toBe(false)
		expect(reads).toHaveLength(2)
		ws.isOpen = true
	})

	it('reads each session as late as possible in a transaction of the app', async () => {
		const lids = range(3).map(person => lidOf(person))
		const { sock, reads } = await start({ sessions: range(3).map(person => rowOf(person)) })
		await sock.authState.keys.transaction(() => sock.assertSessions(lids), 'app')
		expect(reads).toEqual(range(3).map(person => [rowOf(person)]))
	})

	it('does not look for sessions when new ones are forced', async () => {
		const { sock, reads, keysAskedFor } = await start({ sessions: [rowOf(0)] })
		await sock.assertSessions([lidOf(0)], true)
		expect(reads).toEqual([])
		expect(keysAskedFor).toEqual([[lidOf(0)]])
	})

	it('asks the validateSession of an app that has its own, one device at a time', async () => {
		const asked: string[] = []
		let running = 0
		const { sock, reads, lookups, keysAskedFor } = await start({
			config: {
				makeSignalRepository: (...args) => ({
					...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args),
					validateSession: async jid => {
						expect(++running).toBe(1)
						asked.push(jid)
						await new Promise(resolve => setImmediate(resolve))
						running--
						return { exists: jid !== lidOf(1) }
					}
				})
			}
		})
		await sock.assertSessions([lidOf(0), pnOf(3), lidOf(1), lidOf(2)])
		expect(asked).toEqual([lidOf(0), pnOf(3), lidOf(1), lidOf(2)])
		expect(reads).toEqual([])
		expect(lookups).toEqual([])
		expect(keysAskedFor).toEqual([[lidOf(1)]])
	})

	it('goes on when the key stores of other connections do not answer', async () => {
		const sessions = range(250).map(person => rowOf(person))
		const lids = range(250).map(person => lidOf(person))
		for (let i = 0; i < 4; i++) {
			const { sock } = await start({ sessions })
			jest.spyOn(sock.authState.keys, 'get').mockImplementation(() => new Promise(() => {}))
			void sock.assertSessions(lids)
		}

		const { sock } = await start({ sessions })
		expect(await sock.assertSessions(lids)).toBe(false)
	})
})
