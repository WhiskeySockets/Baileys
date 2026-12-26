import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationCreds, SignalDataTypeMap, SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	onSent?: () => void
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		if (!this.isOpen) return false
		this.sent.push(Buffer.from(bytes))
		done?.()
		this.onSent?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')
const { contactHash } = await import('../../Socket/device-cache')

const ALICE = '200000000002@lid'
const ALICE_PN = '200000000001@s.whatsapp.net'
const BOB = '300000000002@lid'
const ME = '100000000002@lid'
const MY_NUMBER = '100000000001'
const GROUP = '120363000000000001@g.us'
const DAY = 24 * 60 * 60

type Notification = { attrs: BinaryNode['attrs']; child: BinaryNode }
type Rows = Map<string, unknown>

const device = (jid: string, id: number) => (id ? jid.replace('@', `:${id}@`) : jid)
const wait = () => new Promise(resolve => setImmediate(resolve))
const settle = async (turns = 40) => {
	for (let i = 0; i < turns; i++) await wait()
}

/** WhatsApp's side: it outlives the sockets of the bot, and sends again what was not acked */
const makeWorld = () => {
	const creds: AuthenticationCreds = {
		...initAuthCreds(),
		me: { id: `${MY_NUMBER}:1@s.whatsapp.net`, lid: '100000000002:1@lid', name: 'Me' }
	}
	const world = {
		creds,
		rows: new Map() as Rows,
		devices: { [ALICE]: [0, 5], [ALICE_PN]: [0, 5], [BOB]: [0], [ME]: [0, 1] } as Record<string, number[]>,
		/** sent to the bot and not acked */
		unacked: new Map<string, Notification>(),
		/** throws, or holds up a save of device lists */
		onSave: undefined as ((lists: Record<string, unknown>) => unknown) | undefined,
		onAnswer: undefined as (() => unknown) | undefined,
		nextId: 0,
		sockets: [] as { end(): Promise<void> }[]
	}

	const start = async (config: Partial<SocketConfig> = {}) => {
		const { rows } = world
		const calls = { reads: [] as string[][], saves: [] as Record<string, unknown>[] }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: {
				creds: world.creds,
				keys: {
					get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
						if (type === 'device-list') calls.reads.push(ids)
						await wait()
						return Object.fromEntries(
							ids.filter(id => rows.get(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
						) as { [id: string]: SignalDataTypeMap[T] }
					},
					set: async data => {
						const lists = data['device-list'] as Record<string, unknown> | undefined
						if (lists) {
							calls.saves.push(lists)
							await world.onSave?.(lists)
						}

						for (const [type, entries] of Object.entries(data)) {
							for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
						}
					}
				}
			},
			logger: P({ level: 'silent' }),
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			cachedGroupMetadata: async () => ({
				id: GROUP,
				owner: undefined,
				subject: 'g',
				addressingMode: 'lid' as never,
				participants: [{ id: ME }, { id: ALICE }, { id: BOB }]
			}),
			makeSignalRepository: (auth, logger, lookup) => {
				const repo = makeLibSignalRepository(auth, logger, lookup)
				repo.validateSession = async () => ({ exists: true })
				repo.encryptMessage = async () => ({ type: 'msg', ciphertext: Buffer.from('pairwise') })
				return repo
			},
			...config
		})
		const transport = sock.ws as unknown as SyntheticSocket
		const seen: BinaryNode[] = []
		let read = 0
		const answer = async () => {
			while (read < transport.sent.length) {
				const frame = transport.sent[read++]!
				const begin = frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3
				const node = await decodeBinaryNode(frame.subarray(begin))
				seen.push(node)
				if (node.tag === 'ack' && node.attrs.class === 'notification') world.unacked.delete(node.attrs.id!)
				if (node.tag !== 'iq') continue
				const result: BinaryNode = {
					tag: 'iq',
					attrs: { id: node.attrs.id!, from: node.attrs.to!, type: 'result' }
				}
				if (node.attrs.xmlns === 'usync') {
					const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
					const users = getBinaryNodeChildren(list, 'user').map(({ attrs: { jid } }) => ({
						tag: 'user',
						attrs: { jid: jid! },
						content: [
							{
								tag: 'devices',
								attrs: {},
								content: [
									{
										tag: 'device-list',
										attrs: {},
										content: (world.devices[jid!] ?? []).map(id => ({
											tag: 'device',
											attrs: { id: String(id), 'key-index': '1', ...(id === 99 ? { is_hosted: 'true' } : {}) }
										}))
									}
								]
							}
						]
					}))
					result.content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
				}

				const send = () => transport.isOpen && transport.emit(`TAG:${node.attrs.id}`, result)
				if (node.attrs.xmlns === 'usync' && world.onAnswer) void Promise.resolve(world.onAnswer()).then(send)
				else setImmediate(send)
			}
		}

		transport.onSent = () => void answer()
		await new Promise<void>(resolve => process.nextTick(resolve))
		const emit = (id: string, { attrs, child }: Notification, isOffline: boolean) =>
			transport.emit('CB:notification', {
				tag: 'notification',
				attrs: { id, type: 'devices', t: '1', ...attrs, ...(isOffline ? { offline: '0' } : {}) },
				content: [child]
			})
		/** what waited for us, and then the mark that this was all */
		const catchUp = () => {
			for (const [id, notification] of world.unacked) emit(id, notification, true)
			transport.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '0' } }] })
		}

		const receivers = (id: string) =>
			seen
				.filter(node => node.tag === 'message' && node.attrs.id === id)
				.flatMap(node =>
					getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to').map(({ attrs }) => attrs.jid!)
				)
		const bot = {
			sock,
			calls,
			catchUp,
			receivers,
			lookups: () => seen.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'usync').length,
			/** @returns who got the message */
			send: async (to = ALICE) => {
				const id = `m${++world.nextId}`
				await sock.relayMessage(to, { conversation: id }, { messageId: id })
				await settle()
				return receivers(id)
			},
			/** sends a notification while the bot is online */
			notify: async (notification: Notification) => {
				const id = `n${++world.nextId}`
				world.unacked.set(id, notification)
				emit(id, notification, false)
				await settle()
			},
			ack: async (id: string, phash: string) => {
				transport.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: ALICE, id, class: 'message', phash } })
				await settle()
			},
			/** `kill -9`: what isn't saved is lost */
			kill: () => {
				world.rows = new Map(rows)
				transport.isOpen = false
				return sock.end(undefined)
			},
			end: () => sock.end(undefined)
		}
		world.sockets.push(bot)
		return bot
	}

	return Object.assign(world, {
		start,
		/** starts the bot and waits until nothing is left that waited for us */
		online: async (config?: Partial<SocketConfig>) => {
			const bot = await start(config)
			bot.catchUp()
			await settle()
			return bot
		},
		/** a notification for the bot, which is not running */
		leave: (notification: Notification) => void world.unacked.set(`n${++world.nextId}`, notification)
	})
}

const change = (tag: 'add' | 'remove', jid: string, id: number, attrs: BinaryNode['attrs'] = {}): Notification => ({
	attrs: { from: jid, ...attrs },
	child: {
		tag,
		attrs: { device_hash: '2:x' },
		content: [
			{ tag: 'device', attrs: { jid: device(jid, id) } },
			{ tag: 'key-index-list', attrs: { ts: '1' } }
		]
	}
})
const update = (from: string, hash: string): Notification => ({
	attrs: { from },
	child: { tag: 'update', attrs: { hash } }
})
const identity = (from: string): Notification => ({
	attrs: { from, type: 'encrypt' },
	child: { tag: 'identity', attrs: {} }
})

describe('device lists of direct chats in the store', () => {
	let world: ReturnType<typeof makeWorld>
	const ALL = [ME, ALICE, device(ALICE, 5)]
	const LEFT = [ME, ALICE]
	const ownRow = () => world.rows.get(`device-list/${MY_NUMBER}`) as string[] | undefined
	const listOf = (jid: string) => world.rows.get(`device-list/${jid}`) as string[] | undefined
	/** a bot that has written to Alice, and was stopped */
	const known = async () => {
		const bot = await world.online()
		await bot.send()
		await bot.end()
		expect(listOf(ALICE)).toBeDefined()
	}

	beforeEach(() => {
		world = makeWorld()
	})
	afterEach(async () => {
		world.onSave = undefined
		for (const socket of world.sockets) await socket.end()
	})

	it('needs no query for the first message after a start, and one read', async () => {
		await known()
		const bot = await world.online()
		expect(await bot.send()).toEqual(ALL)
		expect(bot.lookups()).toBe(0)
		expect(bot.calls.reads).toHaveLength(1)
		expect(bot.calls.saves).toHaveLength(0)
		await bot.send()
		expect(bot.calls.reads).toHaveLength(1)
	})

	it('saves them once per query, and nothing for groups', async () => {
		const bot = await world.online()
		await bot.send(GROUP)
		expect(bot.calls.saves).toHaveLength(0)
		expect(bot.calls.reads).toHaveLength(0)
		await bot.send(BOB)
		await bot.send(BOB)
		expect(listOf(BOB)).toBeUndefined() // the group's lookup has just told
		await bot.end()
		const next = await world.online()
		await next.send(BOB)
		await next.send(BOB)
		expect(next.calls.saves).toHaveLength(1)
		expect(listOf(BOB)).toBeDefined()
	})

	it('keeps hosted devices on their server', async () => {
		world.devices[ALICE] = [0, 99]
		await known()
		const bot = await world.online()
		expect(await bot.send()).toEqual([ME, ALICE, '200000000002:99@hosted.lid'])
		expect(bot.lookups()).toBe(0)
	})

	it('works with a cache of the app that has only get and set', async () => {
		await known()
		const cache = new Map<string, unknown>()
		const userDevicesCache = {
			get: <T>(key: string) => cache.get(key) as T | undefined,
			set: (key: string, value: unknown) => void cache.set(key, value),
			del: (key: string) => void cache.delete(key),
			flushAll: () => cache.clear()
		}
		const bot = await world.online({ userDevicesCache })
		expect(await bot.send()).toEqual(ALL)
		expect(bot.lookups()).toBe(0)
	})

	describe('after changes that waited for the bot', () => {
		beforeEach(known)

		const cases: [string, () => Notification[], () => void, string[]][] = [
			['a removed device', () => [change('remove', ALICE, 5)], () => (world.devices[ALICE] = [0]), LEFT],
			[
				'a device removed by phone number',
				() => [change('remove', ALICE_PN, 5, { lid: ALICE })],
				() => (world.devices[ALICE] = [0]),
				LEFT
			],
			[
				'a new device',
				() => [change('add', ALICE, 7)],
				() => (world.devices[ALICE] = [0, 5, 7]),
				[...ALL, device(ALICE, 7)]
			],
			['an update', () => [update(ALICE, 'none')], () => (world.devices[ALICE] = [0]), LEFT],
			[
				'an update that names only the hash',
				() => [update('400000000000@lid', contactHash('200000000002'))],
				() => (world.devices[ALICE] = [0]),
				LEFT
			],
			['a new identity', () => [identity(ALICE)], () => (world.devices[ALICE] = [0]), LEFT],
			[
				'a new device of ours',
				() => [change('add', ME, 6)],
				() => (world.devices[ME] = [0, 1, 6]),
				[ME, device(ME, 6), ALICE, device(ALICE, 5)]
			],
			[
				'a new device of ours, as WhatsApp tells it',
				() => [
					{ attrs: { from: `${MY_NUMBER}@s.whatsapp.net`, type: 'account_sync' }, child: { tag: 'devices', attrs: {} } }
				],
				() => (world.devices[ME] = [0, 1, 6]),
				[ME, device(ME, 6), ALICE, device(ALICE, 5)]
			],
			[
				'a removed device of ours',
				() => [change('add', ME, 6), change('remove', ME, 6)],
				() => (world.devices[ME] = [0, 1]),
				ALL
			]
		]

		it.each(cases)('asks again: %s', async (_, notifications, apply, expected) => {
			apply()
			for (const notification of notifications()) world.leave(notification)
			const bot = await world.start()
			expect(world.unacked.size).toBeGreaterThan(0)
			// neither before nor right after the end mark, when they still wait to be handled
			bot.catchUp()
			expect((await bot.send()).sort()).toEqual([...expected].sort())
			await settle()
			await bot.kill()
			const next = await world.online()
			expect((await next.send()).sort()).toEqual([...expected].sort())
		})

		it.each(cases)('has deleted the list when the change is acked: %s', async (_, notifications, apply, expected) => {
			apply()
			for (const notification of notifications()) world.leave(notification)
			const bot = await world.start()
			bot.catchUp()
			while (world.unacked.size) await wait()
			await bot.kill()
			const next = await world.online()
			expect((await next.send()).sort()).toEqual([...expected].sort())
		})

		it.each(cases)('forgets it while the bot is online: %s', async (_, notifications, apply, expected) => {
			const bot = await world.online()
			await bot.send()
			apply()
			for (const notification of notifications()) await bot.notify(notification)
			await bot.kill()
			const next = await world.online()
			expect((await next.send()).sort()).toEqual([...expected].sort())
		})
	})

	it('asks while what waited for us still arrives', async () => {
		await known()
		const bot = await world.start()
		world.devices[ALICE] = [0]
		expect(await bot.send()).toEqual(LEFT)
		expect(bot.lookups()).toBe(1)
	})

	it('does not save an answer that a change has overtaken', async () => {
		const bot = await world.online()
		let answer: () => void = () => {}

		world.onAnswer = () => new Promise<void>(resolve => (answer = resolve))
		const sending = bot.send()
		await settle()
		world.onAnswer = undefined
		await bot.notify(change('remove', ALICE, 5))
		answer()
		await sending
		await bot.kill()
		world.devices[ALICE] = [0]
		const next = await world.online()
		expect(await next.send()).toEqual(LEFT)
	})

	it('does not use lists of a day', async () => {
		await known()
		const [entry, ...devices] = listOf(ALICE)!
		const mark = entry!.slice(0, entry!.lastIndexOf(':'))
		const now = Math.floor(Date.now() / 1000)
		for (const [age, lookups] of [
			[DAY - 60, 0],
			[DAY, 1],
			[-60, 1]
		] as const) {
			world.rows.set(`device-list/${ALICE}`, [`${mark}:${now - age}`, ...devices])
			const bot = await world.online()
			expect(await bot.send()).toEqual(ALL)
			expect(bot.lookups()).toBe(lookups)
			await bot.end()
		}
	})

	it('does not use lists after a release that does not update them has logged in', async () => {
		await known()
		// what releases up to 7.3.1 save at each login
		world.rows.set(`device-list/${MY_NUMBER}`, ['1'])
		world.devices[ALICE] = [0]
		const bot = await world.online()
		expect(await bot.send()).toEqual(LEFT)
		// and starts again with a new mark
		await bot.end()
		const next = await world.online()
		expect(await next.send()).toEqual(LEFT)
		expect(next.lookups()).toBe(0)
		expect(ownRow()!.filter(entry => /^\d+$/.test(entry))).toEqual(['1'])
	})

	it('does not use such a list either after another chat has made a new mark', async () => {
		await known()
		world.rows.set(`device-list/${MY_NUMBER}`, ['1'])
		world.devices[ALICE] = [0]
		const bot = await world.online()
		await bot.send(BOB)
		await bot.end()
		expect(ownRow()).toContainEqual(expect.stringMatching(/^mark:/))
		const next = await world.online()
		expect(await next.send()).toEqual(LEFT)
	})

	it('uses the lists of a new login after the credentials were loaded again', async () => {
		const deviceSignature = Uint8Array.from([1, 250, 3])
		world.creds.account = { deviceSignature }
		await known()
		// protobuf's toJSON turns bytes into base64
		world.creds.account = { deviceSignature: Buffer.from(deviceSignature).toString('base64') as never }
		const bot = await world.online()
		expect(await bot.send()).toEqual(ALL)
		expect(bot.lookups()).toBe(0)
	})

	it('does not use lists from before a logout', async () => {
		world.creds.account = { deviceSignature: Buffer.from('first') }
		await known()
		world.creds.account = { deviceSignature: Buffer.from('second') }
		world.devices[ALICE] = [0]
		const bot = await world.online()
		expect(await bot.send()).toEqual(LEFT)
	})

	it('saves the records for session migration before the message goes out, with the lists in one save', async () => {
		const [alice, me] = [ALICE_PN.split('@')[0]!, `${MY_NUMBER}@s.whatsapp.net`]
		world.devices[me] = [0, 1]
		const bot = await world.online()
		let rows: Rows | undefined
		const isSent = new Promise<void>(resolve => {
			const { ws } = bot.sock
			const send = ws.send.bind(ws)
			ws.send = (...args) => {
				if (world.rows.has(`device-list/${alice}`)) rows ??= new Map(world.rows)
				if (bot.calls.saves.length) resolve()
				return send(...args)
			}
		})
		expect(await bot.send(ALICE_PN)).toEqual([me, ALICE_PN, device(ALICE_PN, 5)])
		await isSent
		expect(rows!.get(`device-list/${alice}`)).toEqual(['0', '5'])
		expect(rows!.get(`device-list/${MY_NUMBER}`)).toEqual(['0', expect.stringMatching(/^mark:/)])
		expect(bot.calls.saves).toHaveLength(1)
		expect(Object.keys(bot.calls.saves[0]!).sort()).toEqual([MY_NUMBER, me, alice, ALICE_PN].sort())
	})

	it('saves our own devices for session migration also when its record cannot be read', async () => {
		await known()
		const me = `${MY_NUMBER}@s.whatsapp.net`
		world.devices[me] = [0, 1, 6]
		const bot = await world.online()
		const get = world.rows.get.bind(world.rows)
		world.rows.get = id => {
			if (id.startsWith('device-list/')) throw new Error('disk error')
			return get(id)
		}

		await bot.sock.getUSyncDevices([me], false, false)
		world.rows.get = get
		expect(ownRow()).toEqual(['0', '6'])
	})

	it('keeps the mark when a group lookup by phone number saves our own devices', async () => {
		await known()
		const mark = ownRow()!.find(entry => entry.startsWith('mark:'))
		expect(mark).toBeDefined()
		world.devices[`${MY_NUMBER}@s.whatsapp.net`] = [0, 1, 6]
		const bot = await world.online()
		await bot.sock.getUSyncDevices([`${MY_NUMBER}@s.whatsapp.net`], false, false)
		expect(ownRow()).toEqual(['0', '6', mark])
		expect(await bot.send()).toEqual(ALL)
		expect(bot.lookups()).toBe(1)
	})

	it('sends at once when the lists cannot be read or saved', async () => {
		world.onSave = () => {
			throw new Error('disk full')
		}

		const bot = await world.online()
		expect(await bot.send()).toEqual(ALL)
		world.onSave = () => new Promise(() => {}) // never ends
		expect(await bot.send(BOB)).toEqual([ME, BOB])
		await bot.kill()
		world.onSave = undefined
		await known()
		const get = world.rows.get.bind(world.rows)
		const next = await world.online()
		world.rows.get = id => {
			if (id.startsWith('device-list/')) throw new Error('disk error')
			return get(id)
		}

		expect(await next.send()).toEqual(ALL)
		expect(next.lookups()).toBe(1)
	})

	it('acks a change only after the list is deleted, and does not use it until then', async () => {
		await known()
		const bot = await world.online()
		let fails = 1
		world.onSave = () => {
			if (fails-- > 0) throw new Error('disk full')
		}

		world.devices[ALICE] = [0]
		await bot.notify(change('remove', ALICE, 5))
		expect(world.unacked.size).toBe(1)
		expect(await bot.send()).toEqual(LEFT)
		await new Promise(resolve => setTimeout(resolve, 1100))
		await settle()
		expect(world.unacked.size).toBe(0)
		expect(listOf(ALICE)).toBeNull()
	})

	it('deletes the list when WhatsApp answers with another hash', async () => {
		await known()
		const bot = await world.online()
		await bot.send()
		world.devices[ALICE] = [0, 5, 8]
		world.onAnswer = () => new Promise(() => {}) // the new lookup never ends
		await bot.ack(`m${world.nextId}`, '2:AAAAAAAA')
		await bot.kill()
		world.onAnswer = undefined
		const next = await world.online()
		expect(await next.send()).toEqual([...ALL, device(ALICE, 8)])
	})

	describe('when it is not certain whose list has changed', () => {
		const number = ALICE_PN.split('@')[0]!
		const map = () => {
			world.rows.set(`lid-mapping/${number}`, ALICE.split('@')[0])
			world.rows.set(`lid-mapping/${ALICE.split('@')[0]}_reverse`, number)
		}

		const expectNoOldList = async () => {
			world.devices[ALICE] = [0]
			const next = await world.online()
			expect(await next.send()).toEqual(LEFT)
		}

		beforeEach(known)

		it.each([true, false])('asks again after a hash of the phone number (known to us: %s)', async isMapped => {
			if (isMapped) map()
			const bot = await world.online()
			await bot.notify(update('400000000000@lid', contactHash(number)))
			expect(world.unacked.size).toBe(0)
			await bot.kill()
			await expectNoOldList()
		})

		it('keeps the other lists when the hash is that of the sender', async () => {
			map()
			const bot = await world.online()
			await bot.send(BOB)
			await bot.notify(update(ALICE, contactHash(number)))
			await bot.end()
			expect(listOf(ALICE)).toBeNull()
			const next = await world.online()
			expect(await next.send(BOB)).toEqual([ME, BOB])
			expect(next.lookups()).toBe(0)
		})

		it('asks again after a change by a phone number whose LID we do not know', async () => {
			const bot = await world.online()
			await bot.notify(change('remove', ALICE_PN, 5))
			await bot.kill()
			await expectNoOldList()
		})

		it('acks a change only after it could read whose it is', async () => {
			map()
			const bot = await world.online()
			const get = world.rows.get.bind(world.rows)
			world.rows.get = id => {
				if (id.startsWith('lid-mapping/')) throw new Error('disk error')
				return get(id)
			}

			await bot.notify(change('remove', ALICE_PN, 5))
			expect(world.unacked.size).toBe(1)
			world.rows.get = get
			await new Promise(resolve => setTimeout(resolve, 1100))
			await settle()
			expect(world.unacked.size).toBe(0)
			expect(listOf(ALICE)).toBeNull()
		})

		it('deletes the lists of both addresses when WhatsApp answers with another hash', async () => {
			world.rows.set(`device-list/${ALICE_PN}`, listOf(ALICE))
			map()
			const bot = await world.online()
			await bot.send()
			world.onAnswer = () => new Promise(() => {})
			await bot.ack(`m${world.nextId}`, '2:AAAAAAAA')
			await bot.kill()
			world.onAnswer = undefined
			expect([listOf(ALICE), listOf(ALICE_PN)]).toEqual([null, null])
		})
	})

	it('asks again after a change in a chat that the app ignores', async () => {
		await known()
		const bot = await world.online({ shouldIgnoreJid: jid => jid === ALICE })
		await bot.notify(change('remove', ALICE, 5))
		expect(world.unacked.size).toBe(0)
		await bot.kill()
		world.devices[ALICE] = [0]
		const next = await world.online()
		expect(await next.send()).toEqual(LEFT)
	})

	it('goes on with other notifications when a deletion never ends', async () => {
		await known()
		const bot = await world.online()
		const updates: unknown[] = []
		bot.sock.ev.on('contacts.update', update => updates.push(...update))
		world.onSave = () => new Promise(() => {})
		await bot.notify(change('remove', ALICE, 5))
		await bot.notify({ attrs: { from: BOB, type: 'picture' }, child: { tag: 'set', attrs: { jid: BOB, id: '1' } } })
		expect(updates).toContainEqual(expect.objectContaining({ id: BOB }))
		expect([...world.unacked.values()].map(({ attrs }) => attrs.from)).toEqual([ALICE])
	})

	it('does not bring lists back that another socket on this login has dropped', async () => {
		await known()
		const me = `${MY_NUMBER}@s.whatsapp.net`
		const bot = await world.online()
		await bot.send(BOB) // has read our own record
		const other = await world.online()
		await other.notify(update('400000000000@lid', 'none'))
		await other.end()
		await bot.sock.getUSyncDevices([me], false, false)
		await bot.end()
		world.devices[ALICE] = [0]
		const next = await world.online()
		expect(await next.send()).toEqual(LEFT)
	})

	it('writes nothing after the end, and handles the change after the next start', async () => {
		await known()
		const bot = await world.online()
		let free: () => void = () => {}

		world.onSave = () => new Promise<void>(resolve => (free = resolve))
		await bot.send(BOB)
		await bot.notify(change('remove', ALICE, 5))
		await bot.end()
		const saves = bot.calls.saves.length
		free()
		await settle()
		expect(bot.calls.saves).toHaveLength(saves)
		expect(world.unacked.size).toBe(1)
		world.onSave = undefined
		world.devices[ALICE] = [0]
		const next = await world.online()
		expect(world.unacked.size).toBe(0)
		expect(await next.send()).toEqual(LEFT)
	})

	it('works with damaged records', async () => {
		await known()
		const damage = (row: unknown[]) => [null, 5, {}, ...row]
		const [head, ...devices] = listOf(ALICE)!
		const mark = head!.slice(0, head!.lastIndexOf(':'))
		world.rows.set(`device-list/${MY_NUMBER}`, damage(ownRow()!))
		for (const row of [
			damage([head, ...devices]),
			[`${mark}:x`, ...devices],
			[head, ...devices, 5],
			[head, 'x'],
			'x',
			[mark]
		]) {
			world.rows.set(`device-list/${ALICE}`, row)
			const bot = await world.online()
			expect(await bot.send()).toEqual(ALL)
			expect(bot.lookups()).toBe(1)
			await bot.end()
		}

		const bot = await world.online()
		await bot.notify(change('remove', ALICE, 5))
		expect(world.unacked.size).toBe(0)
		expect(listOf(ALICE)).toBeNull()
	})

	it.each([1, 2, 3, 4, 5, 6, 7, 8])('reaches the devices of the moment in any order of events (%i)', async seed => {
		let state = seed * 7919
		const random = (below: number) => {
			state = (state * 1103515245 + 12345) & 0x7fffffff
			return Math.floor((state / 0x7fffffff) * below) % below
		}

		let bot = await world.start()
		let isCaughtUp = false
		const log: string[] = []
		let lookups = 0
		let sends = 0
		const people = [ALICE, BOB, ME]
		const alter = () => {
			const jid = people[random(3)]!
			const ids = world.devices[jid]!
			const id = 5 + random(4)
			const isThere = ids.includes(id)
			world.devices[jid] = isThere ? ids.filter(other => other !== id) : [...ids, id]
			const kind = random(4)
			log.push(`${kind} ${isThere ? 'remove' : 'add'} ${device(jid, id)}`)
			if (kind === 0) return update(jid, 'none')
			if (kind === 1) return update(random(2) ? jid : '400000000000@lid', contactHash(jid.split('@')[0]!))
			return change(isThere ? 'remove' : 'add', jid, id)
		}

		for (let step = 0; step < 60; step++) {
			const what = random(10)
			if (what < 5) {
				const to = people[random(2)]!
				const expected = [...world.devices[ME]!.filter(id => id !== 1).map(id => device(ME, id))]
				expected.push(...world.devices[to]!.map(id => device(to, id)))
				const got = await bot.send(to)
				log.push(`send ${to}`)
				sends++
				expect({ log, got: got.sort() }).toEqual({ log, got: expected.sort() })
			} else if (what < 7) {
				if (isCaughtUp) await bot.notify(alter())
			} else if (what === 7) {
				world.onSave = random(2)
					? () => {
							if (random(3) === 0) throw new Error('disk full')
						}
					: undefined
			} else {
				log.push('restart')
				lookups += bot.lookups()
				if (random(2)) await bot.kill()
				else await bot.end()
				for (let i = random(3); i > 0; i--) world.leave(alter())
				bot = await world.start()
				isCaughtUp = false
			}

			if (!isCaughtUp && random(3)) {
				log.push('caught up')
				bot.catchUp()
				isCaughtUp = true
			}
		}

		lookups += bot.lookups()
		expect(lookups).toBeLessThan(sends)
	})
})
