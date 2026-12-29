import { jest } from '@jest/globals'
import { makeOfflineNodeProcessor, type MessageType } from '../../Utils/offline-node-processor'
import { type BinaryNode } from '../../WABinary'

function makeNode(id: string, tag = 'message'): BinaryNode {
	return { tag, attrs: { id, from: 'user@s.whatsapp.net', offline: '1' } }
}

describe('makeOfflineNodeProcessor', () => {
	let mockOnUnexpectedError: jest.Mock<(error: Error, msg: string) => void>
	let isWsOpen: boolean
	let yieldCalls: number

	function createProcessor(handlers: Map<MessageType, (node: BinaryNode) => Promise<void>>, batchSize = 10) {
		return makeOfflineNodeProcessor(
			handlers,
			{
				isWsOpen: () => isWsOpen,
				onUnexpectedError: mockOnUnexpectedError,
				yieldToEventLoop: async () => {
					yieldCalls++
				}
			},
			batchSize
		)
	}

	beforeEach(() => {
		mockOnUnexpectedError = jest.fn()
		isWsOpen = true
		yieldCalls = 0
	})

	describe('basic processing', () => {
		it('should process a single enqueued node', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))

			// wait for microtask queue to flush
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1'])
			expect(handler).toHaveBeenCalledTimes(1)
		})

		it('tells how many nodes wait, also after a handler failed', async () => {
			const sizes: number[] = []
			const handler = async (node: BinaryNode) => {
				if (node.attrs.id === 'msg-2') throw new Error('failed')
			}

			const processor = makeOfflineNodeProcessor(new Map([['message', handler]]), {
				isWsOpen: () => true,
				onUnexpectedError: mockOnUnexpectedError,
				yieldToEventLoop: async () => {},
				onBacklogChange: size => sizes.push(size)
			})
			for (const id of ['msg-1', 'msg-2', 'msg-3']) processor.enqueue('message', makeNode(id))
			await new Promise(r => setTimeout(r, 10))
			expect(sizes).toEqual([1, 1, 2, 2, 1, 0])
		})

		it('should process multiple nodes in FIFO order', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('message', makeNode('msg-2'))
			processor.enqueue('message', makeNode('msg-3'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1', 'msg-2', 'msg-3'])
		})

		it('should dispatch nodes to correct handler by type', async () => {
			const messageIds: string[] = []
			const callIds: string[] = []
			const receiptIds: string[] = []
			const notificationIds: string[] = []

			const handlers = new Map<MessageType, (node: BinaryNode) => Promise<void>>([
				[
					'message',
					async n => {
						messageIds.push(n.attrs.id!)
					}
				],
				[
					'call',
					async n => {
						callIds.push(n.attrs.id!)
					}
				],
				[
					'receipt',
					async n => {
						receiptIds.push(n.attrs.id!)
					}
				],
				[
					'notification',
					async n => {
						notificationIds.push(n.attrs.id!)
					}
				]
			])

			const processor = createProcessor(handlers)
			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('call', makeNode('call-1', 'call'))
			processor.enqueue('receipt', makeNode('rcpt-1', 'receipt'))
			processor.enqueue('notification', makeNode('notif-1', 'notification'))

			await new Promise(r => setTimeout(r, 10))
			expect(messageIds).toEqual(['msg-1'])
			expect(callIds).toEqual(['call-1'])
			expect(receiptIds).toEqual(['rcpt-1'])
			expect(notificationIds).toEqual(['notif-1'])
		})
	})

	describe('error resilience', () => {
		it('should continue processing after a handler throws', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				if (node.attrs.id === 'msg-2') {
					throw new Error('handler crash')
				}

				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('message', makeNode('msg-2'))
			processor.enqueue('message', makeNode('msg-3'))

			await new Promise(r => setTimeout(r, 10))
			// msg-1 and msg-3 should be processed, msg-2 error should be caught
			expect(processed).toEqual(['msg-1', 'msg-3'])
			expect(mockOnUnexpectedError).toHaveBeenCalledTimes(1)
			expect(mockOnUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing offline message')
		})

		it('should continue processing after multiple handler errors', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				if (node.attrs.id === 'msg-1' || node.attrs.id === 'msg-3') {
					throw new Error('crash')
				}

				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			for (let i = 1; i <= 5; i++) {
				processor.enqueue('message', makeNode(`msg-${i}`))
			}

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-2', 'msg-4', 'msg-5'])
			expect(mockOnUnexpectedError).toHaveBeenCalledTimes(2)
		})

		it('should report unknown node type and continue', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			// Enqueue an unknown type
			processor.enqueue('unknown-type' as MessageType, makeNode('unknown-1'))
			processor.enqueue('message', makeNode('msg-1'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1'])
			expect(mockOnUnexpectedError).toHaveBeenCalledWith(
				expect.objectContaining({ message: expect.stringContaining('unknown offline node type') }),
				'processing offline node'
			)
		})
	})

	describe('connection awareness', () => {
		it('should stop processing when connection closes', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				processed.push(node.attrs.id!)
				if (node.attrs.id === 'msg-2') {
					isWsOpen = false
				}
			})

			const processor = createProcessor(new Map([['message', handler]]))
			for (let i = 1; i <= 5; i++) {
				processor.enqueue('message', makeNode(`msg-${i}`))
			}

			await new Promise(r => setTimeout(r, 10))
			// Should stop after msg-2 closes the connection
			expect(processed).toEqual(['msg-1', 'msg-2'])
		})

		it('should resume processing when new nodes are enqueued after connection reopens', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				processed.push(node.attrs.id!)
			})

			// Start with closed connection
			isWsOpen = false
			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual([])

			// Reopen connection and enqueue new node
			isWsOpen = true
			processor.enqueue('message', makeNode('msg-2'))

			await new Promise(r => setTimeout(r, 10))
			// Both nodes should now be processed (msg-1 was still in queue)
			expect(processed).toEqual(['msg-1', 'msg-2'])
		})
	})

	describe('batch yielding', () => {
		// the time limit of a turn would add breaks on a busy computer
		beforeEach(() => {
			jest.spyOn(performance, 'now').mockReturnValue(0)
		})

		afterEach(() => {
			jest.restoreAllMocks()
		})

		it('should yield to event loop after batchSize nodes', async () => {
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockResolvedValue(undefined)
			const batchSize = 3
			const processor = createProcessor(new Map([['message', handler]]), batchSize)

			for (let i = 1; i <= 7; i++) {
				processor.enqueue('message', makeNode(`msg-${i}`))
			}

			await new Promise(r => setTimeout(r, 10))
			expect(handler).toHaveBeenCalledTimes(7)
			// 7 nodes with batchSize 3 => yields after 3rd and 6th = 2 yields
			expect(yieldCalls).toBe(2)
		})

		it('should NOT yield for fewer nodes than batchSize', async () => {
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockResolvedValue(undefined)
			const processor = createProcessor(new Map([['message', handler]]), 10)

			for (let i = 1; i <= 5; i++) {
				processor.enqueue('message', makeNode(`msg-${i}`))
			}

			await new Promise(r => setTimeout(r, 10))
			expect(handler).toHaveBeenCalledTimes(5)
			expect(yieldCalls).toBe(0)
		})

		it('yields before the batch is full when the nodes take long', async () => {
			let now = 0
			const clock = jest.spyOn(performance, 'now').mockImplementation(() => now)
			let processed = 0
			const yieldedAt: number[] = []
			const handler = async () => {
				processed++
				// the first ones are slow
				now += processed <= 4 ? 6 : 0.1
			}

			try {
				const processor = makeOfflineNodeProcessor(new Map([['message', handler]]), {
					isWsOpen: () => true,
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: async () => void yieldedAt.push(processed)
				})
				for (let i = 0; i < 30; i++) processor.enqueue('message', makeNode(`msg-${i}`))
				await new Promise(r => setTimeout(r, 10))
			} finally {
				clock.mockRestore()
			}

			expect(yieldedAt.slice(0, 4)).toEqual([2, 4, 14, 24])
		})

		it('should yield exactly at batchSize boundary', async () => {
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockResolvedValue(undefined)
			const processor = createProcessor(new Map([['message', handler]]), 3)

			for (let i = 1; i <= 3; i++) {
				processor.enqueue('message', makeNode(`msg-${i}`))
			}

			await new Promise(r => setTimeout(r, 10))
			expect(handler).toHaveBeenCalledTimes(3)
			expect(yieldCalls).toBe(1)
		})
	})

	describe('isProcessing guard', () => {
		it('should not start a second processing loop for concurrent enqueues', async () => {
			let resolveFirst: (() => void) | undefined
			const firstPromise = new Promise<void>(r => {
				resolveFirst = r
			})
			let callCount = 0

			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async () => {
				callCount++
				if (callCount === 1) {
					// Block on first node to simulate slow processing
					await firstPromise
				}
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))

			// Give time for first processing to start
			await new Promise(r => setTimeout(r, 5))

			// Enqueue while first is still processing
			processor.enqueue('message', makeNode('msg-2'))
			processor.enqueue('message', makeNode('msg-3'))

			// Release the first handler
			resolveFirst!()

			await new Promise(r => setTimeout(r, 10))
			expect(handler).toHaveBeenCalledTimes(3)
		})
	})

	describe('mixed error types', () => {
		it('should handle both handler errors and unknown types in sequence', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(async node => {
				if (node.attrs.id === 'msg-2') {
					throw new Error('boom')
				}

				processed.push(node.attrs.id!)
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('message', makeNode('msg-2')) // will throw
			processor.enqueue('bogus' as MessageType, makeNode('x')) // unknown type
			processor.enqueue('message', makeNode('msg-3'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1', 'msg-3'])
			expect(mockOnUnexpectedError).toHaveBeenCalledTimes(2)
		})

		it('should continue processing after a handler throws synchronously', async () => {
			const processed: string[] = []
			const handler = jest.fn<(node: BinaryNode) => Promise<void>>().mockImplementation(node => {
				if (node.attrs.id === 'msg-1') {
					throw new Error('sync handler crash')
				}

				processed.push(node.attrs.id!)
				return Promise.resolve()
			})

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('message', makeNode('msg-2'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-2'])
			expect(mockOnUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing offline message')

			processor.enqueue('message', makeNode('msg-3'))
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-2', 'msg-3'])
		})

		it('should reset isProcessing if yieldToEventLoop rejects so future enqueues do not stall', async () => {
			const processed: string[] = []
			let failNextYield = true
			const processor = makeOfflineNodeProcessor(
				new Map([
					[
						'message',
						async node => {
							processed.push(node.attrs.id!)
						}
					]
				]),
				{
					isWsOpen: () => isWsOpen,
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: async () => {
						if (failNextYield) {
							failNextYield = false
							throw new Error('yield failure')
						}
					}
				},
				1
			)

			processor.enqueue('message', makeNode('msg-1'))
			processor.enqueue('message', makeNode('msg-2'))

			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1'])
			expect(mockOnUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing offline nodes')

			processor.enqueue('message', makeNode('msg-3'))
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1', 'msg-2', 'msg-3'])
		})

		it('should reset isProcessing if isWsOpen throws so future enqueues do not stall', async () => {
			const processed: string[] = []
			let throwOnce = true
			const processor = makeOfflineNodeProcessor(
				new Map([
					[
						'message',
						async node => {
							processed.push(node.attrs.id!)
						}
					]
				]),
				{
					isWsOpen: () => {
						if (throwOnce) {
							throwOnce = false
							throw new Error('ws state error')
						}

						return true
					},
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: async () => {}
				}
			)

			processor.enqueue('message', makeNode('msg-1'))
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual([])
			expect(mockOnUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing offline nodes')

			processor.enqueue('message', makeNode('msg-2'))
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1', 'msg-2'])
		})
	})

	it('forgets the nodes of an ended connection, except those to keep', async () => {
		const processed: string[] = []
		const sizes: number[] = []
		const processor = makeOfflineNodeProcessor(
			new Map([['message', async node => void processed.push(node.attrs.id!)]]),
			{
				isWsOpen: () => isWsOpen,
				onUnexpectedError: mockOnUnexpectedError,
				yieldToEventLoop: async () => {},
				onBacklogChange: size => sizes.push(size)
			}
		)
		isWsOpen = false
		for (const id of ['old-1', 'kept', 'old-2']) processor.enqueue('message', makeNode(id))
		processor.clear(node => node.attrs.id === 'kept')
		// otherwise the next connection could wait for stanzas that are gone
		expect(sizes).toEqual([1, 2, 3, 1])
		isWsOpen = true
		processor.enqueue('message', makeNode('new'))
		await new Promise(r => setTimeout(r, 10))
		expect(processed).toEqual(['kept', 'new'])
	})

	it('takes breaks also when each node is handled before the next one comes', async () => {
		let breaks = 0
		const processor = makeOfflineNodeProcessor(new Map([['message', async () => {}]]), {
			isWsOpen: () => true,
			onUnexpectedError: mockOnUnexpectedError,
			yieldToEventLoop: async () => void breaks++
		})
		for (let i = 0; i < 25; i++) {
			processor.enqueue('message', makeNode(`msg-${i}`))
			// as Bun does between the stanzas of one socket read
			for (let k = 0; k < 20; k++) await Promise.resolve()
		}

		expect(breaks).toBe(2)
	})

	it('does not go through all nodes that wait for each new one', () => {
		const sizes: number[] = []
		const processor = makeOfflineNodeProcessor(new Map([['message', () => new Promise<void>(() => {})]]), {
			isWsOpen: () => true,
			onUnexpectedError: mockOnUnexpectedError,
			yieldToEventLoop: async () => {},
			onBacklogChange: size => sizes.push(size)
		})
		const filter = jest.spyOn(Array.prototype, 'filter')
		try {
			for (let i = 0; i < 100; i++) processor.enqueue('message', makeNode(`msg-${i}`))
			expect(filter).not.toHaveBeenCalled()
		} finally {
			filter.mockRestore()
		}

		// the first one is being handled
		expect(sizes.at(-1)).toBe(99)
	})

	describe('enqueueBehind', () => {
		const chatOf = (_: MessageType, { attrs }: BinaryNode) => attrs.chat
		const node = (chat: string): BinaryNode => ({ tag: 'message', attrs: { chat } })
		const flush = () => new Promise<void>(resolve => setImmediate(resolve))
		const makeProcessor = (handler: (node: BinaryNode) => Promise<void>) =>
			makeOfflineNodeProcessor(new Map([['message', handler]]), {
				isWsOpen: () => true,
				chatOf,
				onUnexpectedError: mockOnUnexpectedError,
				yieldToEventLoop: flush
			})

		it('handles live nodes after all older ones, one at a time, also when handlers throw', async () => {
			const done: string[] = []
			const processor = makeProcessor(async ({ attrs }) => {
				await flush()
				done.push(attrs.chat!)
				throw new Error('failed')
			})
			const live = (chat: string, name: string, turns: number) =>
				processor.enqueueBehind('message', node(chat), async () => {
					for (let i = 0; i < turns; i++) await flush()
					done.push(name)
					throw new Error('failed')
				})
			for (const chat of ['A', 'A', 'B']) processor.enqueue('message', node(chat))
			expect(live('A', 'live 1', 5)).toBe(true)
			expect(live('A', 'live 2', 0)).toBe(true)
			expect(live('C', 'live 3', 0)).toBe(false)
			while (done.length < 5) await flush()
			expect(done).toEqual(['A', 'A', 'B', 'live 1', 'live 2'])
			expect(live('A', 'live 4', 0)).toBe(false)
		})

		it('does not count live nodes among those that wait', () => {
			jest.useFakeTimers()
			try {
				const sizes: number[] = []
				const processor = makeOfflineNodeProcessor(new Map([['message', () => new Promise<void>(() => {})]]), {
					isWsOpen: () => true,
					chatOf,
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: flush,
					onBacklogChange: size => sizes.push(size)
				})
				const receive = () => processor.enqueue('message', node('A'))
				receive()
				receive()
				processor.enqueueBehind('message', node('A'), async () => {})
				receive()
				jest.advanceTimersByTime(10_000)
				receive()
				// the first one is being handled
				expect(sizes).toEqual([1, 1, 2, 3])
			} finally {
				jest.useRealTimers()
			}
		})

		it('waits for the node that is being handled', async () => {
			const done: string[] = []
			const processor = makeProcessor(async () => {
				await flush()
				done.push('A')
			})
			processor.enqueue('message', node('A'))
			expect(processor.enqueueBehind('message', node('A'), async () => void done.push('live'))).toBe(true)
			while (done.length < 2) await flush()
			expect(done).toEqual(['A', 'live'])
		})

		it('does not wait for a handler that never ends for more than ten seconds', () => {
			jest.useFakeTimers()
			try {
				const processor = makeProcessor(() => new Promise(() => {}))
				const work = jest.fn(async () => {})
				for (const chat of ['A', 'B']) processor.enqueue('message', node(chat))
				for (const chat of ['A', 'B']) processor.enqueueBehind('message', node(chat), work)
				jest.advanceTimersByTime(9_999)
				expect(work).not.toHaveBeenCalled()
				jest.advanceTimersByTime(1)
				expect(work).toHaveBeenCalledTimes(2)
			} finally {
				jest.useRealTimers()
			}
		})

		it('does not wait for a queue that has stopped', async () => {
			jest.useFakeTimers()
			try {
				const work = jest.fn(async () => {})
				const processor = makeOfflineNodeProcessor(
					new Map([['message', async () => {}]]),
					{
						isWsOpen: () => true,
						chatOf,
						onUnexpectedError: mockOnUnexpectedError,
						yieldToEventLoop: () => Promise.reject(new Error('failed'))
					},
					1
				)
				for (let i = 0; i < 2; i++) processor.enqueue('message', node('A'))
				processor.enqueueBehind('message', node('A'), work)
				for (let i = 0; i < 10; i++) await Promise.resolve()
				jest.advanceTimersByTime(10_000)
				expect(work).toHaveBeenCalledTimes(1)
			} finally {
				jest.useRealTimers()
			}
		})

		it.each(['handlers', 'breaks'])('keeps the order when long %s put the older ones off', async slow => {
			jest.useFakeTimers()
			try {
				const done: string[] = []
				const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
				const processor = makeOfflineNodeProcessor(
					new Map([
						[
							'message',
							async ({ attrs }) => {
								if (slow === 'handlers') await sleep(4_000)
								done.push(attrs.chat!)
							}
						]
					]),
					{
						isWsOpen: () => true,
						chatOf,
						onUnexpectedError: mockOnUnexpectedError,
						yieldToEventLoop: () => sleep(slow === 'breaks' ? 12_000 : 0)
					},
					1
				)
				for (let i = 0; i < 6; i++) processor.enqueue('message', node('A'))
				processor.enqueueBehind('message', node('A'), async () => void done.push('live'))
				for (let i = 0; i < 100; i++) {
					jest.advanceTimersByTime(1_000)
					for (let j = 0; j < 10; j++) await Promise.resolve()
				}

				expect(done).toEqual([...Array(6).fill('A'), 'live'])
				expect(jest.getTimerCount()).toBe(0)
			} finally {
				jest.useRealTimers()
			}
		})

		it('waits only once for a handler that never ends', () => {
			jest.useFakeTimers()
			try {
				const startedAt = Date.now()
				const done: string[] = []
				const processor = makeProcessor(() => new Promise(() => {}))
				const live = (name: string) => {
					const work = async () => void done.push(`${name} ${(Date.now() - startedAt) / 1000}`)
					if (!processor.enqueueBehind('message', node('A'), work)) void work()
				}

				processor.enqueue('message', node('A'))
				processor.enqueue('message', node('A'))
				live('at 0')
				jest.advanceTimersByTime(5_000)
				live('at 5')
				jest.advanceTimersByTime(15_000)
				live('at 20')
				jest.advanceTimersByTime(40_000)
				live('at 60')
				// a reconnect of the same socket, with an older one in the queue again
				processor.clear(() => false)
				processor.enqueue('message', node('A'))
				live('after it')
				// the second one goes with the first, or a later one would overtake it
				expect(done).toEqual(['at 0 10', 'at 5 10', 'at 20 20', 'at 60 60', 'after it 60'])
			} finally {
				jest.useRealTimers()
			}
		})

		it.each([1, 2])('does not wait for good when a handler never ends that began %i connections ago', connections => {
			jest.useFakeTimers()
			try {
				const work = jest.fn(async () => {})
				const processor = makeOfflineNodeProcessor(new Map([['message', () => new Promise<void>(() => {})]]), {
					isWsOpen: () => true,
					chatOf,
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: async () => {}
				})
				processor.enqueue('message', node('A'))
				for (let i = 0; i < connections; i++) {
					processor.clear(() => false)
					processor.enqueue('message', node('A'))
				}

				processor.enqueueBehind('message', node('A'), work)
				jest.advanceTimersByTime(10_000)
				expect(work).toHaveBeenCalledTimes(1)
			} finally {
				jest.useRealTimers()
			}
		})

		it('waits five minutes at most while a long queue moves, and live ones keep their order', async () => {
			jest.useFakeTimers()
			try {
				const processor = makeProcessor(() => new Promise(resolve => setTimeout(resolve, 5_000)))
				const done: string[] = []
				for (let i = 0; i < 100; i++) processor.enqueue('message', node('A'))
				const live = (id: string) => processor.enqueueBehind('message', node('A'), async () => void done.push(id))
				live('first')
				await jest.advanceTimersByTimeAsync(100_000)
				live('second')
				await jest.advanceTimersByTimeAsync(199_000)
				expect(done).toEqual([])
				await jest.advanceTimersByTimeAsync(1_000)
				expect(done).toEqual(['first', 'second'])
				processor.clear(() => false)
			} finally {
				jest.useRealTimers()
			}
		})

		it('does not wait for a handler of the last connection', () => {
			const processor = makeProcessor(() => new Promise(() => {}))
			processor.enqueue('message', node('A'))
			processor.clear(() => false)
			expect(processor.enqueueBehind('message', node('A'), async () => {})).toBe(false)
		})

		it('waits again once a slow handler has ended', async () => {
			jest.useFakeTimers()
			try {
				const ends: (() => void)[] = []
				const processor = makeProcessor(() => new Promise(resolve => ends.push(resolve)))
				const live = () => processor.enqueueBehind('message', node('A'), async () => {})
				processor.enqueue('message', node('A'))
				processor.enqueue('message', node('A'))
				expect(live()).toBe(true)
				jest.advanceTimersByTime(10_000)
				expect(live()).toBe(false)
				ends[0]!()
				for (let i = 0; i < 10; i++) await Promise.resolve()
				expect(live()).toBe(true)
				processor.clear(() => false)
			} finally {
				jest.useRealTimers()
			}
		})

		it.each(['the end of its connection', 'ten seconds'])(
			'is not held up by a live handler that never ends after %s',
			async until => {
				jest.useFakeTimers()
				const settle = async () => {
					for (let i = 0; i < 20; i++) await Promise.resolve()
				}

				try {
					const done: string[] = []
					const processor = makeOfflineNodeProcessor(
						new Map([['message', async ({ attrs }: BinaryNode) => void done.push(attrs.chat!)]]),
						{ isWsOpen: () => true, chatOf, onUnexpectedError: mockOnUnexpectedError, yieldToEventLoop: async () => {} }
					)
					processor.enqueue('message', node('A'))
					const work = jest.fn(() => new Promise<void>(() => {}))
					expect(processor.enqueueBehind('message', node('A'), work)).toBe(true)
					await settle()
					expect(work).toHaveBeenCalledTimes(1)

					if (until === 'ten seconds') {
						processor.enqueue('message', node('B'))
						jest.advanceTimersByTime(9_999)
						await settle()
						expect(done).toEqual(['A'])
						jest.advanceTimersByTime(1)
					} else {
						processor.clear(() => false)
						processor.enqueue('message', node('B'))
					}

					await settle()
					expect(done).toEqual(['A', 'B'])
					expect(jest.getTimerCount()).toBe(0)
				} finally {
					jest.useRealTimers()
				}
			}
		)

		it('is held up by a live handler that never ends for ten seconds in all, also when more of its chat wait', async () => {
			jest.useFakeTimers()
			const settle = async () => {
				for (let i = 0; i < 20; i++) await Promise.resolve()
			}

			try {
				const done: string[] = []
				const processor = makeOfflineNodeProcessor(
					new Map([['message', async ({ attrs }: BinaryNode) => void done.push(attrs.chat!)]]),
					{ isWsOpen: () => true, chatOf, onUnexpectedError: mockOnUnexpectedError, yieldToEventLoop: async () => {} }
				)
				// all of the chat wait for the first one
				const work = jest.fn(() => new Promise<void>(() => {}))
				processor.enqueue('message', node('A'))
				processor.enqueueBehind('message', node('A'), work)
				await settle()
				jest.advanceTimersByTime(1_000)
				processor.enqueueBehind('message', node('A'), work)
				processor.enqueueBehind('message', node('A'), work)
				processor.enqueue('message', node('B'))
				jest.advanceTimersByTime(9_000)
				await settle()
				expect(work).toHaveBeenCalledTimes(3)
				expect(done).toEqual(['A', 'B'])
				expect(jest.getTimerCount()).toBe(0)
			} finally {
				jest.useRealTimers()
			}
		})

		it('reports the error of a live handler also when the queue has gone on without it', async () => {
			const onUnexpectedError = jest.fn()
			const processor = makeOfflineNodeProcessor(new Map([['message', async () => {}]]), {
				isWsOpen: () => true,
				chatOf,
				onUnexpectedError,
				yieldToEventLoop: async () => {}
			})
			let fail: (error: Error) => void = () => {}

			const work = jest.fn(() => new Promise<void>((_, reject) => (fail = reject)))
			processor.enqueue('message', node('A'))
			processor.enqueueBehind('message', node('A'), work)
			await new Promise(resolve => setImmediate(resolve))
			expect(work).toHaveBeenCalledTimes(1)
			processor.clear(() => false)
			await new Promise(resolve => setImmediate(resolve))
			const error = new Error('from a listener')
			fail(error)
			await new Promise(resolve => setImmediate(resolve))
			expect(onUnexpectedError).toHaveBeenCalledWith(error, expect.any(String))
		})

		it('handles the kept nodes of a chat before its live ones when the connection ends, and each once', async () => {
			const handled: string[] = []
			let isOpen = true
			let letGo!: () => void
			const isOver = new Promise<void>(resolve => (letGo = resolve))
			const processor = makeOfflineNodeProcessor(
				new Map([
					[
						'message',
						async ({ attrs }: BinaryNode) => {
							if (attrs.id === 'hangs') return isOver
							handled.push(attrs.id!)
						}
					]
				]),
				{ isWsOpen: () => isOpen, chatOf, onUnexpectedError: jest.fn(), yieldToEventLoop: async () => {} }
			)
			const post = (id: string, chat: string): BinaryNode => ({ tag: 'message', attrs: { id, chat } })
			processor.enqueue('message', post('hangs', 'C'))
			for (const id of ['1', '2']) processor.enqueue('message', post(id, 'A'))
			processor.enqueue('message', post('dropped', 'A'))
			processor.enqueue('message', post('waits', 'B'))
			for (const id of ['live 1', 'live 2']) {
				processor.enqueueBehind('message', post(id, 'A'), async () => {
					handled.push(id)
				})
			}

			isOpen = false
			processor.clear(({ attrs }) => attrs.id !== 'dropped')
			await new Promise(resolve => setImmediate(resolve))
			expect(handled).toEqual(['1', '2', 'live 1', 'live 2'])

			// without a live one behind it, a kept node waits for the next connection
			letGo()
			await new Promise(resolve => setImmediate(resolve))
			isOpen = true
			processor.start()
			await new Promise(resolve => setImmediate(resolve))
			expect(handled).toEqual(['1', '2', 'live 1', 'live 2', 'waits'])
		})

		it.each(['an older', 'a live'])(
			'leaves the order to the end of the connection when %s node takes too long while it closes',
			async slow => {
				jest.useFakeTimers()
				try {
					const handled: string[] = []
					let isOpen = true
					const never = () => new Promise<void>(() => {})
					const processor = makeOfflineNodeProcessor(
						new Map([
							[
								'message',
								async ({ attrs }: BinaryNode) => {
									if (attrs.chat === 'hangs') return never()
									if (attrs.chat === 'A') handled.push('older')
								}
							]
						]),
						{ isWsOpen: () => isOpen, chatOf, onUnexpectedError: jest.fn(), yieldToEventLoop: async () => {} }
					)
					processor.enqueue('message', node(slow === 'a live' ? 'B' : 'hangs'))
					if (slow === 'a live') {
						processor.enqueueBehind('message', node('B'), never)
						for (let i = 0; i < 20; i++) await Promise.resolve()
					}

					processor.enqueue('message', node('A'))
					processor.enqueueBehind('message', node('A'), async () => void handled.push('live'))
					isOpen = false
					jest.advanceTimersByTime(20_000)
					expect(handled).toEqual([])
					processor.clear(() => true)
					for (let i = 0; i < 10; i++) await Promise.resolve()
					expect(handled).toEqual(['older', 'live'])
				} finally {
					jest.useRealTimers()
				}
			}
		)

		it('stops waiting when the connection ends, and handles each live node once', () => {
			jest.useFakeTimers()
			try {
				const processor = makeProcessor(() => new Promise(() => {}))
				const work = jest.fn(async () => {})
				for (const chat of ['A', 'B']) processor.enqueue('message', node(chat))
				for (const chat of ['A', 'B']) processor.enqueueBehind('message', node(chat), work)
				processor.clear(() => true)
				expect(work).toHaveBeenCalledTimes(2)
				jest.advanceTimersByTime(20_000)
				expect(work).toHaveBeenCalledTimes(2)
			} finally {
				jest.useRealTimers()
			}
		})
	})
})
