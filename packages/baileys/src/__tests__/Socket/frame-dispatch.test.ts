import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects */
class FakeSocketClient extends AbstractSocketClient {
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
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

/** frames the fake noise handler hands to the socket on the next 'message' event */
let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
	const ws = sock.ws as unknown as FakeSocketClient
	const receive = async (...frames: BinaryNode[]) => {
		nextFrames = frames
		ws.emit('message', Buffer.alloc(0))
		await settle()
	}

	return {
		sock,
		ws,
		receive,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const node: BinaryNode = { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: {} }] }

describe('received frame dispatch', () => {
	it('still reaches the other listeners when one listener throws', async () => {
		const { ws, receive, teardown } = await setup()
		try {
			const reached: string[] = []
			ws.on('frame', () => {
				throw new Error('frame listener failed')
			})
			ws.on('CB:ib,from:s.whatsapp.net', () => {
				throw new Error('specific listener failed')
			})
			ws.on('CB:ib,,dirty', () => reached.push('CB:ib,,dirty'))
			ws.on('CB:ib', () => reached.push('CB:ib'))

			await receive(node, node)
			expect(reached).toEqual(['CB:ib,,dirty', 'CB:ib', 'CB:ib,,dirty', 'CB:ib'])
		} finally {
			await teardown()
		}
	})

	it('logs a rejected async listener instead of leaving it unhandled', async () => {
		const { ws, receive, teardown } = await setup()
		const unhandled = jest.fn()
		const closed = jest.fn()
		process.on('unhandledRejection', unhandled)
		ws.on('close', closed)
		const listenerError = jest.spyOn(ws, 'onListenerError')
		try {
			const reached: string[] = []
			const failure = new Error('async listener failed')
			ws.on('CB:ib', async () => {
				throw failure
			})
			ws.on('CB:ib', () => reached.push('second'))

			await receive(node)
			expect(reached).toEqual(['second'])
			expect(listenerError).toHaveBeenCalledWith(failure, 'CB:ib')
			expect(unhandled).not.toHaveBeenCalled()
			expect(closed).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
			await teardown()
		}
	})

	describe('frame names', () => {
		const iq: BinaryNode = {
			tag: 'iq',
			attrs: { id: 'names-1', type: 'set', xmlns: 'w' },
			content: [{ tag: 'pair', attrs: {} }]
		}
		const names = [
			'frame',
			'TAG:names-1',
			'CB:iq,id:names-1,pair',
			'CB:iq,id:names-1',
			'CB:iq,id',
			'CB:iq,type:set,pair',
			'CB:iq,type:set',
			'CB:iq,type',
			'CB:iq,xmlns:w,pair',
			'CB:iq,xmlns:w',
			'CB:iq,xmlns',
			'CB:iq,,pair',
			'CB:iq'
		]

		it('are all offered, in a fixed order', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached: string[] = []
				for (const name of [...names].reverse()) ws.on(name, () => reached.push(name))
				await receive(iq)
				expect(reached).toEqual(names)
			} finally {
				await teardown()
			}
		})

		it.each([
			{ children: 'none', tag: 'childless', content: undefined, end: '' },
			{ children: 'an empty list', tag: 'empty-list', content: [], end: 'undefined' },
			{ children: 'bytes', tag: 'binary', content: new Uint8Array(1), end: '' }
		])('are the same as ever when the content is $children', async ({ tag, content, end }) => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached: string[] = []
				const listened = [`CB:${tag},type:a,${end}`, `CB:${tag},,${end}`]
				for (const name of listened) ws.on(name, () => reached.push(name))
				await receive({ tag, attrs: { type: 'a' }, content })
				expect(reached).toEqual(listened)
			} finally {
				await teardown()
			}
		})

		it('may have a colon in the attribute', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached: string[] = []
				const listened = ['CB:colon,xml:lang:en,x', 'CB:colon,xml:lang:en', 'CB:colon,xml:lang']
				for (const name of listened) ws.on(name, () => reached.push(name))
				await receive({ tag: 'colon', attrs: { 'xml:lang': 'en' }, content: [{ tag: 'x', attrs: {} }] })
				expect(reached).toEqual(listened)
			} finally {
				await teardown()
			}
		})

		it('may have a comma in the tag or the attribute', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached: string[] = []
				const listened = ['CB:comma,a,b:1', 'CB:comma,a,b', 'CB:comma,tag,c:2', 'CB:comma,tag,c']
				for (const name of listened) ws.on(name, () => reached.push(name))
				await receive({ tag: 'comma', attrs: { 'a,b': '1' } }, { tag: 'comma,tag', attrs: { c: '2' } })
				expect(reached).toEqual(listened)
			} finally {
				await teardown()
			}
		})

		// a tag of its own for each: the socket remembers which attributes anyone listened to
		it.each(['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const)(
			'reach a listener added with %s',
			async method => {
				const { ws, receive, teardown } = await setup()
				try {
					const reached: string[] = []
					const tag = `via-${method}`
					ws[method](`CB:${tag},type:a`, () => reached.push('attribute'))
					ws[method](`CB:${tag},,child`, () => reached.push('child'))
					const frame: BinaryNode = { tag, attrs: { type: 'a' }, content: [{ tag: 'child', attrs: {} }] }
					await receive(frame, frame)
					const once = ['attribute', 'child']
					expect(reached).toEqual(method.toLowerCase().includes('once') ? once : [...once, ...once])
				} finally {
					await teardown()
				}
			}
		)

		it('reach a listener that was added while the same frame is delivered', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached = jest.fn()
				ws.once('frame', () => ws.on('CB:late,type:a', reached))
				await receive({ tag: 'late', attrs: { type: 'a' } })
				expect(reached).toHaveBeenCalledTimes(1)
			} finally {
				await teardown()
			}
		})

		it('reach a listener that another listener of the same acknowledgement added', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const reached: string[] = []
				const listen = (name: string) => ws.on(name, () => reached.push(name))
				ws.once('CB:ack,class:message', () => ['CB:ack,error:479', 'CB:ack,,'].forEach(listen))
				listen('CB:ack')
				const attrs = { class: 'message', id: 'ack-1', from: '1@g.us', error: '479' }
				await receive({ tag: 'ack', attrs })
				expect(reached).toEqual(['CB:ack,error:479', 'CB:ack,,', 'CB:ack'])
			} finally {
				await teardown()
			}
		})

		it('no longer reach a listener that was taken out', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const removed = jest.fn()
				const kept = jest.fn()
				ws.on('CB:iq,type:set', removed)
				ws.on('CB:iq,type:set', kept)
				ws.on('CB:iq,xmlns', removed)
				ws.off('CB:iq,type:set', removed)
				ws.off('TAG:unknown', removed)
				ws.removeAllListeners('CB:iq,xmlns')
				await receive(iq)
				expect(removed).not.toHaveBeenCalled()
				expect(kept).toHaveBeenCalledTimes(1)

				ws.removeAllListeners()
				expect(ws.eventNames()).toEqual([])
				await receive(iq)
				expect(kept).toHaveBeenCalledTimes(1)
			} finally {
				await teardown()
			}
		})

		it('all pass through an emit that the bot replaced', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const seen: string[] = []
				const reached = jest.fn()
				ws.on('CB:filtered', reached)
				const emit = ws.emit.bind(ws)
				ws.emit = (event: string | symbol, ...args: unknown[]) => {
					if (event === 'message') return emit(event, ...args)
					seen.push(String(event))
					return event === 'CB:filtered' ? false : emit(event, ...args)
				}

				await receive({ tag: 'filtered', attrs: { id: 'f-1', type: 'a' } })
				expect(seen).toEqual([
					'frame',
					'TAG:f-1',
					'CB:filtered,id:f-1,',
					'CB:filtered,id:f-1',
					'CB:filtered,id',
					'CB:filtered,type:a,',
					'CB:filtered,type:a',
					'CB:filtered,type',
					'CB:filtered,,',
					'CB:filtered'
				])
				expect(reached).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		})

		it('all pass through an emit that a listener for the same frame replaces', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const seen: string[] = []
				ws.on('CB:replaced,type:a', () => {
					const emit = ws.emit.bind(ws)
					ws.emit = (event: string | symbol, ...args: unknown[]) => {
						seen.push(String(event))
						return emit(event, ...args)
					}
				})
				await receive({ tag: 'replaced', attrs: { type: 'a', extra: 'b' }, content: [{ tag: 'x', attrs: {} }] })
				expect(seen.filter(event => event.startsWith('CB:'))).toEqual([
					'CB:replaced,type',
					'CB:replaced,extra:b,x',
					'CB:replaced,extra:b',
					'CB:replaced,extra',
					'CB:replaced,,x',
					'CB:replaced'
				])
			} finally {
				await teardown()
			}
		})

		it('has the name of the first child when a listener for its last attribute replaces the emit', async () => {
			const { ws, receive, teardown } = await setup()
			try {
				const seen: string[] = []
				ws.on('CB:late,type:a', () => {
					const emit = ws.emit.bind(ws)
					ws.emit = (event: string | symbol, ...args: unknown[]) => {
						seen.push(String(event))
						return emit(event, ...args)
					}
				})
				await receive({ tag: 'late', attrs: { type: 'a' }, content: [{ tag: 'x', attrs: {} }] })
				expect(seen).toEqual(['CB:late,type', 'CB:late,,x', 'CB:late'])
			} finally {
				await teardown()
			}
		})
	})

	it('answers the query it belongs to, beside other listeners for its ID', async () => {
		const { sock, ws, receive, teardown } = await setup()
		try {
			const reached = jest.fn()
			ws.on('TAG:answer-1', reached)
			const reply: BinaryNode = { tag: 'iq', attrs: { id: 'answer-1', type: 'result' } }
			const pending = sock.query({ tag: 'iq', attrs: { id: 'answer-1', type: 'get' } })
			await receive({ tag: 'iq', attrs: { id: 'answer-2', type: 'result' } }, reply)
			await expect(pending).resolves.toBe(reply)
			expect(reached).toHaveBeenCalledTimes(1)
		} finally {
			await teardown()
		}
	})

	it('reaches listeners that another one adds after one too many to remember', async () => {
		const { ws, receive, teardown } = await setup()
		try {
			const reached: string[] = []
			ws.on('CB:cap,first:a', () => {
				// from here on the process looks for every name, so this is the last test here
				for (let i = 0; i <= 1_000; i++) ws.on(`CB:many-${i},x`, () => {})
				for (const name of ['CB:cap,other:b', 'CB:cap,,x']) ws.on(name, () => reached.push(name))
			})
			await receive({ tag: 'cap', attrs: { first: 'a', other: 'b' }, content: [{ tag: 'x', attrs: {} }] })
			expect(reached).toEqual(['CB:cap,other:b', 'CB:cap,,x'])
		} finally {
			await teardown()
		}
	})
})
