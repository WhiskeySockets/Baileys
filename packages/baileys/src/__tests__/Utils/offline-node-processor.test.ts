import { jest } from '@jest/globals'
import { stat } from 'fs'
import { nextTurn } from '../../Utils/map-yielding'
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
				now += processed <= 4 ? 6 : 0.5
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

		it('waits a full turn again when a later batch resumes from a store read', async () => {
			let handled = 0
			const turns: string[] = []
			const handler = async () => {
				if (++handled === 4) {
					await new Promise<void>((resolve, reject) => {
						stat(process.execPath, err => (err ? reject(err) : resolve()))
					})
				}
			}

			await new Promise<void>(resolve => {
				const processor = makeOfflineNodeProcessor(
					new Map([['message', handler]]),
					{
						isWsOpen: () => true,
						onUnexpectedError: mockOnUnexpectedError,
						yieldToEventLoop: async () => {
							turns.push('full')
							await nextTurn()
						},
						yieldAgain: async () => {
							turns.push('short')
							await new Promise<void>(r => setImmediate(r))
						},
						onEmpty: resolve
					},
					2
				)
				for (let i = 0; i < 7; i++) processor.enqueue('message', makeNode(String(i)))
			})
			expect(turns).toEqual(['full', 'full', 'short'])
		})

		it('uses yieldAgain after the first yield and still lets due timers run after a poll callback', async () => {
			// performance.now() stands still in these tests
			const block = (ms: number) => {
				const until = process.hrtime.bigint() + BigInt(ms * 1_000_000)
				while (process.hrtime.bigint() < until);
			}

			let firstYields = 0
			let laterYields = 0
			let timerRanOnFirst = false
			let timerRanOnSecond = false
			let handled = 0

			await new Promise<void>(resolve => {
				stat(process.execPath, () => {
					const handler = async () => {
						handled++
						if (handled === 3) {
							setTimeout(() => (timerRanOnFirst = true), 1)
							block(5)
						} else if (handled === 6) {
							setTimeout(() => (timerRanOnSecond = true), 1)
							block(5)
						}
					}

					const processor = makeOfflineNodeProcessor(
						new Map([['message', handler]]),
						{
							isWsOpen: () => true,
							onUnexpectedError: mockOnUnexpectedError,
							yieldToEventLoop: async () => {
								firstYields++
								await nextTurn()
							},
							yieldAgain: async () => {
								laterYields++
								await new Promise<void>(r => setImmediate(r))
							},
							onEmpty: () => resolve()
						},
						3
					)

					for (let i = 1; i <= 7; i++) {
						processor.enqueue('message', makeNode(`msg-${i}`))
					}
				})
			})

			expect(firstYields).toBe(1)
			expect(laterYields).toBe(1)
			expect(timerRanOnFirst).toBe(true)
			expect(timerRanOnSecond).toBe(true)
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
		const processor = createProcessor(new Map([['message', async node => void processed.push(node.attrs.id!)]]))
		isWsOpen = false
		for (const id of ['old-1', 'kept', 'old-2']) processor.enqueue('message', makeNode(id))
		processor.clear(node => node.attrs.id === 'kept')
		isWsOpen = true
		processor.enqueue('message', makeNode('new'))
		await new Promise(r => setTimeout(r, 10))
		expect(processed).toEqual(['kept', 'new'])
	})

	it('tells when no node waits any more, and takes new ones from there', async () => {
		const seen: string[] = []
		const processor = makeOfflineNodeProcessor(
			new Map([['message', async node => void seen.push(node.attrs.id!)]]),
			{
				isWsOpen: () => true,
				onUnexpectedError: mockOnUnexpectedError,
				yieldToEventLoop: async () => {},
				onEmpty: () => {
					seen.push('empty')
					if (seen.length < 4) processor.enqueue('message', makeNode('msg-3'))
				}
			},
			1
		)
		processor.enqueue('message', makeNode('msg-1'))
		processor.enqueue('message', makeNode('msg-2'))
		await new Promise(r => setTimeout(r, 10))
		expect(seen).toEqual(['msg-1', 'msg-2', 'empty', 'msg-3', 'empty'])
	})
})
