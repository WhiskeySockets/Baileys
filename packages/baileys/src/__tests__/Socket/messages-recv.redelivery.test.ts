import { jest } from '@jest/globals'
import EventEmitter from 'events'
import { readFileSync } from 'fs'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SocketConfig, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** fake socket client that never connects and records each frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { MISSING_KEYS_ERROR_TEXT } = await import('../../Utils/decode-wa-message')
const { makeSession } = await import('../TestUtils/session')

const GROUP = '120363000000000000@g.us'
const OTHER_GROUP = '120363000000000001@g.us'
const SENDER = '100000000000000@lid'

const stickerStanza = (from = GROUP): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'STICKER1',
		from,
		participant: SENDER,
		type: 'media',
		t: Math.floor(Date.now() / 1000).toString()
	},
	content: [
		{
			tag: 'plaintext',
			attrs: { mediatype: 'sticker' },
			content: proto.Message.encode({ stickerMessage: { mimetype: 'image/webp', fileLength: 1024 } }).finish()
		}
	]
})

/** the Noise handshake never runs, so a sent frame is plain: the intro, a length of 3 bytes, then the node */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async (
	config: { shouldSyncHistoryMessage?: () => boolean; getMessage?: SocketConfig['getMessage'] } = {},
	session?: Awaited<ReturnType<typeof makeSession>>
) => {
	const { state, clear } = session ?? (await makeSession())
	state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
	// Jest fails on a rejection that nobody handles, so those of handlers go to `failures`
	EventEmitter.captureRejections = true
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false, ...config })
	EventEmitter.captureRejections = false
	const failures: unknown[] = []
	const ws = sock.ws as unknown as FakeSocketClient
	const upserts: WAMessage[] = []
	const emitter = sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages)) as unknown as EventEmitter
	emitter.on('error', error => failures.push(error))

	return {
		sock,
		ws,
		failures,
		/** what the socket answered each stanza with: the tag, and the type of a receipt */
		answers: async () =>
			(await Promise.all(ws.sent.map(decodeSentFrame)))
				.filter(node => node.tag === 'receipt' || node.tag === 'ack')
				.map(node => [node.tag, node.attrs.type].filter(Boolean).join(' ')),
		/** stanza ids the socket sent a receipt for, one entry per receipt */
		receipts: async () =>
			(await Promise.all(ws.sent.map(decodeSentFrame)))
				.filter(node => node.tag === 'receipt')
				.map(node => node.attrs.id),
		/** releases buffered events, then returns every upserted message */
		upserts: async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const waitFor = async (check: () => Promise<boolean>) => {
	for (let waited = 0; !(await check()) && waited < 2000; waited += 10) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}

	expect(await check()).toBe(true)
}

describe('a redelivered message stanza', () => {
	it('upserts a sticker that WhatsApp delivers twice only once', async () => {
		const { ws, receipts, upserts, teardown } = await setup()
		try {
			ws.emit('CB:message', stickerStanza())
			await waitFor(async () => (await upserts()).some(msg => msg.key.id === 'STICKER1'))

			// the redelivery comes after the event buffer flushed, so the buffer cannot merge the two
			ws.emit('CB:message', stickerStanza())
			await waitFor(async () => (await receipts()).filter(id => id === 'STICKER1').length === 2)

			expect((await upserts()).filter(msg => msg.key.id === 'STICKER1')).toHaveLength(1)
		} finally {
			await teardown()
		}
	})

	it('upserts one message id from one sender in two chats twice', async () => {
		const { ws, upserts, teardown } = await setup()
		try {
			ws.emit('CB:message', stickerStanza())
			ws.emit('CB:message', stickerStanza(OTHER_GROUP))
			const chats = async () => (await upserts()).filter(msg => msg.key.id === 'STICKER1').map(msg => msg.key.remoteJid)
			await waitFor(async () => (await chats()).length === 2)

			expect((await chats()).sort()).toEqual([GROUP, OTHER_GROUP])
		} finally {
			await teardown()
		}
	})

	it('keeps the public upsertMessage free of the claim', async () => {
		const { sock, upserts, teardown } = await setup()
		try {
			const msg: WAMessage = {
				key: { remoteJid: GROUP, fromMe: false, id: 'INJECTED1', participant: SENDER },
				message: { conversation: 'hello' },
				messageTimestamp: Math.floor(Date.now() / 1000)
			}
			await sock.upsertMessage(msg, 'notify')
			await upserts()
			await sock.upsertMessage(msg, 'notify')

			expect((await upserts()).filter(upsert => upsert.key.id === 'INJECTED1')).toHaveLength(2)
		} finally {
			await teardown()
		}
	})

	it('upserts a redelivery again when the first upsert failed before processMessage', async () => {
		// the socket calls this callback once per sync type at start, so count only the calls after setup
		let armed = false
		let calls = 0
		const shouldSyncHistoryMessage = () => {
			if (!armed) return true
			calls++
			if (calls === 1) throw new Error('synthetic callback failure')
			return false
		}

		const { ws, upserts, teardown } = await setup({ shouldSyncHistoryMessage })
		armed = true
		const historyStanza = (): BinaryNode => ({
			tag: 'message',
			attrs: {
				id: 'HISTORY1',
				from: GROUP,
				participant: SENDER,
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString()
			},
			content: [
				{
					tag: 'plaintext',
					attrs: {},
					content: proto.Message.encode({
						protocolMessage: { type: 5, historySyncNotification: { syncType: 2 } }
					}).finish()
				}
			]
		})
		try {
			ws.emit('CB:message', historyStanza())
			await waitFor(async () => calls === 1)
			await upserts()

			ws.emit('CB:message', historyStanza())
			await waitFor(async () => calls === 2)
		} finally {
			await teardown()
		}
	})

	it.each([
		['one-to-one message', { from: SENDER }, []],
		// a history bundle for one member has an empty group part next to its own
		[
			'history bundle',
			{ from: GROUP, participant: SENDER },
			[{ tag: 'enc', attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' }, content: new Uint8Array() }]
		]
	])('only acknowledges a %s whose key was used before a restart', async (_, from, others) => {
		const { sock, ws, answers, teardown } = await setup()
		try {
			sock.signalRepository.decryptMessage = async () => {
				throw new Error(MISSING_KEYS_ERROR_TEXT)
			}

			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'DIRECT1', ...from, type: 'text', t: Math.floor(Date.now() / 1000).toString() },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }, ...others]
			})
			await waitFor(async () => (await answers()).length === 1)

			expect((await answers())[0]).toMatch(/^ack/)
		} finally {
			await teardown()
		}
	})

	describe('in a group, that fails like a duplicate', () => {
		const text = proto.Message.encode({ conversation: 'hello' }).finish()
		const groupStanza = (participant: string): BinaryNode => ({
			tag: 'message',
			attrs: { id: 'GROUP1', from: GROUP, participant, type: 'text', t: Math.floor(Date.now() / 1000).toString() },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
		})

		it.each([SENDER, '100000000000000:2@lid'])('asks for it again when the app never got it, from %s', async sender => {
			const { sock, ws, answers, teardown } = await setup()
			try {
				// a late message fails like a duplicate
				sock.signalRepository.decryptGroupMessage = async () => {
					throw new Error(MISSING_KEYS_ERROR_TEXT)
				}

				ws.emit('CB:message', groupStanza(sender))
				await waitFor(async () => (await answers()).length === 1)

				expect(await answers()).toEqual(['receipt retry'])
			} finally {
				await teardown()
			}
		})

		it.each([SENDER, '100000000000000:2@lid', '100000000000000:99@hosted.lid', '15550000001:99@hosted'])(
			'only acknowledges it when the app got it, from %s',
			async sender => {
				const { sock, ws, answers, upserts, teardown } = await setup()
				try {
					// nobody here answers the question for the LID of a phone number
					sock.signalRepository.lidMapping.getLIDForPN = async () => null
					sock.signalRepository.decryptGroupMessage = async () => Buffer.concat([text, Buffer.from([1])])
					ws.emit('CB:message', groupStanza(sender))
					await waitFor(async () => (await upserts()).length === 1)

					sock.signalRepository.decryptGroupMessage = async () => {
						throw new Error(MISSING_KEYS_ERROR_TEXT)
					}

					ws.emit('CB:message', groupStanza(sender))
					await waitFor(async () => (await answers()).length === 2)

					expect((await answers())[1]).toMatch(/^ack/)
					expect(await upserts()).toHaveLength(1)
				} finally {
					await teardown()
				}
			}
		)

		it('asks for it again while the handler of the app is not done, and only acknowledges it afterwards', async () => {
			const { sock, ws, answers, upserts, teardown } = await setup()
			let finish!: () => void
			const isDone = new Promise<void>(resolve => (finish = resolve))
			try {
				sock.signalRepository.decryptGroupMessage = async () => Buffer.concat([text, Buffer.from([1])])
				sock.ev.process(async events => void (events['messages.upsert'] && (await isDone)))
				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => (await upserts()).length === 1)
				sock.signalRepository.decryptGroupMessage = async () => {
					throw new Error(MISSING_KEYS_ERROR_TEXT)
				}

				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 2)
				expect((await answers())[1]).toBe('receipt retry')
				finish()
				await new Promise(resolve => setImmediate(resolve))
				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 3)
				expect((await answers())[2]).toMatch(/^ack/)
			} finally {
				await teardown()
			}
		})

		it('asks for it again when the handler of the app failed, and then gives it to the app', async () => {
			const { sock, ws, answers, teardown } = await setup()
			const got: string[] = []
			let isFailing = true
			try {
				sock.signalRepository.decryptGroupMessage = async () => Buffer.concat([text, Buffer.from([1])])
				sock.ev.process(async events => {
					await new Promise(resolve => setImmediate(resolve))
					const messages = events['messages.upsert']?.messages.filter(({ message }) => message) ?? []
					if (messages.length && isFailing) throw new Error('failed')
					got.push(...messages.map(m => m.key.id!))
				})
				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 1)

				isFailing = false
				const { decryptGroupMessage } = sock.signalRepository
				sock.signalRepository.decryptGroupMessage = async () => {
					throw new Error(MISSING_KEYS_ERROR_TEXT)
				}

				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 2)
				expect((await answers())[1]).toBe('receipt retry')

				sock.signalRepository.decryptGroupMessage = decryptGroupMessage
				ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => got.length > 0)
				expect(got).toEqual(['GROUP1'])
			} finally {
				await teardown()
			}
		})

		/** The sender's key can be read, but not the message */
		const partialStanza = () => {
			const node = groupStanza(SENDER)
			node.content = [
				{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([2]) },
				...(node.content as BinaryNode[])
			]
			return node
		}

		const makeReadable = (sock: Awaited<ReturnType<typeof setup>>['sock'], isReadable: boolean) => {
			const key = proto.Message.encode({ senderKeyDistributionMessage: {} }).finish()
			sock.signalRepository.decryptMessage = async () => Buffer.concat([key, Buffer.from([1])])
			sock.signalRepository.processSenderKeyDistributionMessage = async () => {}

			sock.signalRepository.decryptGroupMessage = async () => {
				if (!isReadable) throw new Error(MISSING_KEYS_ERROR_TEXT)
				return Buffer.concat([text, Buffer.from([1])])
			}
		}

		it.each([true, false])(
			'is given to the app at once while a handler still has the first one, which then fails: %s',
			async isFailing => {
				const { sock, ws, answers, teardown } = await setup()
				const results: string[] = []
				let finish!: () => void
				const isDone = new Promise<void>(resolve => (finish = resolve))
				let isStarted = false
				try {
					sock.ev.process(async events => {
						for (const { message } of events['messages.upsert']?.messages ?? []) {
							if (!isStarted) {
								isStarted = true
								await isDone
								if (isFailing) results.push('failed')
								if (isFailing) throw new Error('failed')
							}

							results.push(message?.conversation || 'unreadable')
						}
					})
					const receive = async (node: BinaryNode, isReadable: boolean, count: number) => {
						makeReadable(sock, isReadable)
						ws.emit('CB:message', node)
						await waitFor(async () => (await answers()).length === count)
						// an unreadable one goes on only after the delay of its retry receipt
						await new Promise(resolve => setTimeout(resolve, 400))
					}

					await receive(groupStanza(SENDER), true, 1)
					expect(isStarted).toBe(true)
					await receive(groupStanza(SENDER), true, 2)
					await receive(partialStanza(), false, 3)
					finish()
					await new Promise(resolve => setTimeout(resolve, 150))
					// the first two can end in any order, but no unreadable one follows
					expect(results).toEqual(['hello', isFailing ? 'failed' : 'hello'])
					await receive(groupStanza(SENDER), true, 4)
					expect(results).toHaveLength(2)
				} finally {
					finish()
					await teardown()
				}
			}
		)

		it.each(['partly', 'not'])('does not take the place of a readable one if it can %s be read', async how => {
			const { sock, ws, answers, upserts, teardown } = await setup()
			try {
				// as during the offline sync, twice as a single one ends after a moment
				sock.ev.buffer()
				sock.ev.buffer()
				const receive = (node: BinaryNode) => ws.emit('CB:message', { ...node, attrs: { ...node.attrs, offline: '1' } })
				makeReadable(sock, true)
				receive(groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 1)
				makeReadable(sock, false)
				receive(how === 'partly' ? partialStanza() : groupStanza(SENDER))
				await waitFor(async () => (await answers()).length === 2)
				await new Promise(resolve => setTimeout(resolve, 400))
				expect((await upserts()).map(({ message }) => message?.conversation)).toEqual(['hello'])
			} finally {
				await teardown()
			}
		})

		it('reaches a listener that was added after the first one had come', async () => {
			const { sock, ws, answers, teardown } = await setup()
			try {
				sock.ev.removeAllListeners('messages.upsert')
				makeReadable(sock, true)
				const receive = async (count: number) => {
					ws.emit('CB:message', groupStanza(SENDER))
					await waitFor(async () => (await answers()).length === count)
					await new Promise(resolve => setTimeout(resolve, 50))
					sock.ev.flush()
				}

				await receive(1)
				const got: WAMessage[] = []
				sock.ev.on('messages.upsert', ({ messages }) => void got.push(...messages))
				await receive(2)
				await receive(3)
				expect(got.map(({ message }) => message?.conversation)).toEqual(['hello'])
			} finally {
				await teardown()
			}
		})

		describe('and comes again after a reconnect, as its receipt was lost', () => {
			const GROUP_KEY = Buffer.from([1, ...proto.Message.encode({ senderKeyDistributionMessage: {} }).finish(), 1])
			const fail = async () => {
				throw new Error(MISSING_KEYS_ERROR_TEXT)
			}

			const read = async () => Buffer.concat([text, Buffer.from([1])])
			const direct = { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([2]) }

			type Socket = Awaited<ReturnType<typeof setup>>

			/** Gives the message to a first socket, and again to a second one that can't read any part of it */
			const redeliver = async ({
				node = groupStanza(SENDER),
				config,
				first,
				shown = 0,
				isSameAccount = true
			}: {
				node?: BinaryNode
				config?: Parameters<typeof setup>[0]
				/** what happens at the first socket */
				first: (socket: Socket) => Promise<void> | void
				/** how many messages its app has to get before it ends */
				shown?: number
				isSameAccount?: boolean
			}) => {
				const session = await makeSession()
				const old = await setup(config, session)
				old.sock.signalRepository.decryptGroupMessage = read
				await first(old)
				old.ws.emit('CB:message', node)
				await waitFor(async () => (await old.answers()).length > 0)
				await waitFor(async () => (await old.upserts()).length >= shown)
				await old.sock.end(undefined)

				const next = await setup({}, isSameAccount ? session : undefined)
				try {
					next.sock.signalRepository.decryptMessage = fail
					next.sock.signalRepository.decryptGroupMessage = fail
					next.ws.emit('CB:message', node)
					await waitFor(async () => (await next.answers()).length === 1)
					return (await next.answers())[0]!
				} finally {
					await next.teardown()
				}
			}

			const answered = async (count: number, socket: Socket) =>
				waitFor(async () => (await socket.answers()).length === count)

			it('counts a decrypted comment when the app gets it in place of its envelope', async () => {
				const fixture = new URL('../../../../core/test/fixtures/message-secret-kat.json', import.meta.url)
				const v = JSON.parse(readFileSync(fixture, 'utf8')).addon.find(
					({ name }: { name: string }) => name === 'enc-comment'
				)
				const data = proto.Message.encode({
					encCommentMessage: {
						targetMessageKey: { remoteJid: GROUP, participant: v.originalSender, fromMe: false, id: v.stanzaId },
						encIv: Buffer.from(v.iv, 'hex'),
						encPayload: Buffer.from(v.ciphertext, 'hex')
					}
				}).finish()
				const seen: WAMessage[] = []
				const answer = await redeliver({
					node: groupStanza(v.addonSender),
					config: { getMessage: async () => ({ messageContextInfo: { messageSecret: Buffer.from(v.secret, 'hex') } }) },
					shown: 1,
					first({ sock }) {
						sock.signalRepository.decryptGroupMessage = async () => Buffer.concat([data, Buffer.from([1])])
						sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages))
					}
				})
				expect(seen.map(m => m.message?.conversation)).toEqual(['nice post'])
				expect(answer).toMatch(/^ack/)
			})

			it('only acknowledges it when the app has it', async () => {
				expect(await redeliver({ first() {} })).toMatch(/^ack/)
			})

			it('only acknowledges it when the app has it from `ev.process()`', async () => {
				const got: string[] = []
				const answer = await redeliver({
					first({ sock }) {
						sock.ev.removeAllListeners('messages.upsert')
						sock.ev.process(
							async events => void got.push(...(events['messages.upsert']?.messages ?? []).map(m => m.key.id!))
						)
					}
				})
				expect(got).toEqual(['GROUP1'])
				expect(answer).toMatch(/^ack/)
			})

			it('asks for it again when only the key of the group could be read', async () => {
				const node = groupStanza(SENDER)
				node.content = [direct, ...(node.content as BinaryNode[])]
				const answer = await redeliver({
					node,
					// as one that can't be read yet
					shown: 1,
					first({ sock }) {
						sock.signalRepository.decryptMessage = async () => GROUP_KEY.subarray(1)
						sock.signalRepository.processSenderKeyDistributionMessage = async () => {}

						sock.signalRepository.decryptGroupMessage = fail
					}
				})
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when the work on it failed', async () => {
				const history = {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
						historySyncNotification: {}
					}
				}
				let isReady = false
				const answer = await redeliver({
					config: {
						shouldSyncHistoryMessage() {
							if (isReady) throw new Error('failed')
							return true
						}
					},
					first({ sock }) {
						isReady = true
						const data = proto.Message.encode(history).finish()
						sock.signalRepository.decryptGroupMessage = async () => Buffer.concat([data, Buffer.from([1])])
					}
				})
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when the handler of the app failed', async () => {
				const answer = await redeliver({
					first({ sock }) {
						sock.ev.on('messages.upsert', () => {
							throw new Error('failed')
						})
					}
				})
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when a handler from `ev.process()` failed later', async () => {
				let failures: unknown[] = []
				const answer = await redeliver({
					first(socket) {
						;({ failures } = socket)
						socket.sock.ev.process(async events => {
							await new Promise(resolve => setImmediate(resolve))
							if (events['messages.upsert']) throw new Error('failed')
						})
					}
				})
				expect(answer).toBe('receipt retry')
				// the app still learns of it
				expect(failures).toEqual([new Error('failed')])
			})

			it('asks for it again when a handler from `ev.process()` is not done with it', async () => {
				const answer = await redeliver({
					first({ sock }) {
						sock.ev.process(async events => {
							if (events['messages.upsert']) await new Promise(() => {})
						})
					}
				})
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when the app had stopped listening', async () => {
				const answer = await redeliver({
					first({ sock }) {
						sock.ev.removeAllListeners('messages.upsert')
					}
				})
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when a new listener could not get it either', async () => {
				const got: string[] = []
				const answer = await redeliver({
					first({ sock }) {
						// this also takes away what calls the listeners of single events
						;(sock.ev.removeAllListeners as () => void)()
						sock.ev.on('messages.upsert', ({ messages }) => void got.push(...messages.map(m => m.key.id!)))
					}
				})
				expect(got).toEqual([])
				expect(answer).toBe('receipt retry')
			})

			it('asks for it again when it was read only after the end', async () => {
				const session = await makeSession()
				const old = await setup({}, session)
				let finish!: () => void
				const reading = new Promise<void>(resolve => (finish = resolve))
				let isReading = false
				old.sock.signalRepository.decryptGroupMessage = async () => {
					isReading = true
					await reading
					return read()
				}

				old.ws.emit('CB:message', groupStanza(SENDER))
				await waitFor(async () => isReading)
				old.sock.ev.removeAllListeners('messages.upsert')
				void old.sock.end(undefined)
				finish()
				await answered(1, old)

				const next = await setup({}, session)
				try {
					next.sock.signalRepository.decryptGroupMessage = fail
					next.ws.emit('CB:message', groupStanza(SENDER))
					await answered(1, next)
					expect(await next.answers()).toEqual(['receipt retry'])
				} finally {
					await next.teardown()
				}
			})

			it('asks for it again when another account has it', async () => {
				expect(await redeliver({ first() {}, isSameAccount: false })).toBe('receipt retry')
			})
		})
	})
})
