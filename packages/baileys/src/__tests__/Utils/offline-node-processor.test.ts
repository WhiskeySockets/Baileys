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

	describe('group messages waiting on a sender', () => {
		const group = (id: string, offline = false): BinaryNode => ({
			tag: 'message',
			attrs: { id, from: '120363000000000001@g.us', participant: 'a@lid', ...(offline ? { offline: '1' } : {}) }
		})
		const tick = () => new Promise<void>(resolve => setImmediate(resolve))

		it('yields between batches of live messages released by the same sender', async () => {
			const seen: string[] = []
			const handler = async (node: BinaryNode) => {
				seen.push(node.attrs.id!)
			}

			const processor = makeOfflineNodeProcessor(
				new Map([['message', handler]]),
				{ isWsOpen: () => isWsOpen, onUnexpectedError: mockOnUnexpectedError, yieldToEventLoop: tick },
				2
			)
			processor.enqueue('message', group('key', true))
			for (const id of ['a', 'b', 'c', 'd']) processor.enqueue('message', group(id))

			await tick()
			expect(seen).toEqual(['key', 'a'])
			await tick()
			expect(seen).toEqual(['key', 'a', 'b', 'c'])
			await tick()
			expect(seen).toEqual(['key', 'a', 'b', 'c', 'd'])
		})

		it('restarts stalled offline work when a dependent live message arrives', async () => {
			const seen: string[] = []
			const handler = async (node: BinaryNode) => {
				seen.push(node.attrs.id!)
			}

			const processor = makeOfflineNodeProcessor(
				new Map([['message', handler]]),
				{
					isWsOpen: () => isWsOpen,
					onUnexpectedError: mockOnUnexpectedError,
					yieldToEventLoop: async () => {
						if (++yieldCalls === 1) throw new Error('yield failure')
					}
				},
				1
			)
			processor.enqueue('message', group('first', true))
			processor.enqueue('message', group('second', true))
			await tick()
			expect(seen).toEqual(['first'])
			expect(mockOnUnexpectedError).toHaveBeenCalledTimes(1)

			processor.enqueue('message', group('live'))
			await tick()
			expect(seen).toEqual(['first', 'second', 'live'])
		})

		it.each([true, false])('keeps unrelated offline work independent (queued first: %s)', async unrelatedFirst => {
			const started: string[] = []
			let release!: () => void
			const blocked = new Promise<void>(resolve => (release = resolve))
			const handler = async (node: BinaryNode) => {
				started.push(node.attrs.id!)
				if (node.attrs.id === (unrelatedFirst ? 'other' : 'live')) await blocked
			}

			const processor = createProcessor(new Map([['message', handler]]))
			processor.enqueue('message', group('key', true))
			if (unrelatedFirst) processor.enqueue('message', makeNode('other'))
			processor.enqueue('message', group('live'))
			if (!unrelatedFirst) processor.enqueue('message', makeNode('other'))
			try {
				await tick()
				expect(started[0]).toBe('key')
				expect(started.slice(1).sort()).toEqual(['live', 'other'])
			} finally {
				release()
				await tick()
			}
		})

		it.each([true, false])('drops waiting live messages on disconnect (socket open: %s)', async open => {
			const seen: string[] = []
			let release!: () => void
			const blocked = new Promise<void>(resolve => (release = resolve))
			const handler = async (node: BinaryNode) => {
				seen.push(node.attrs.id!)
				if (node.attrs.id === 'key') await blocked
			}

			const processor = createProcessor(
				new Map([
					['message', handler],
					['status', handler]
				])
			)
			processor.enqueue('status', { ...group('key', true), tag: 'status' })
			processor.enqueue('message', group('live'))
			processor.enqueue('message', group('next'))
			isWsOpen = open
			if (open) processor.clearMessages()
			release()
			await tick()
			expect(seen).toEqual(['key'])
			expect(processor.hasEarlier('message', group('new'))).toBe(false)
			isWsOpen = true
			processor.enqueue('message', group('live', true))
			await tick()
			expect(seen).toEqual(['key', 'live'])
		})

		it('preserves sender order across live and offline arrivals even after a handler fails', async () => {
			const seen: string[] = []
			let release!: () => void
			const blocked = new Promise<void>(resolve => (release = resolve))
			const handler = async (node: BinaryNode) => {
				seen.push(node.attrs.id!)
				if (node.attrs.id === 'live') {
					await blocked
					throw new Error('failed handler')
				}
			}

			const processor = createProcessor(new Map([['message', handler]]))
			for (const node of [group('key', true), group('live'), group('next'), group('offline', true), group('last')]) {
				processor.enqueue('message', node)
			}

			await tick()
			expect(seen).toEqual(['key', 'live'])
			release()
			await tick()
			expect(seen).toEqual(['key', 'live', 'next', 'offline', 'last'])
			expect(mockOnUnexpectedError).toHaveBeenCalledTimes(1)
			expect(processor.hasEarlier('message', group('new'))).toBe(false)
		})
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

		it('should know which sender keys an earlier message may still bring', async () => {
			const finish: Array<() => void> = []
			const handler = jest
				.fn<(node: BinaryNode) => Promise<void>>()
				.mockImplementation(() => new Promise(resolve => finish.push(resolve)))
			const inChat = (from: string, participant?: string): BinaryNode => ({
				tag: 'message',
				attrs: { id: 'msg', from, ...(participant ? { participant } : {}) }
			})
			const group = '120363000000000001@g.us'

			const processor = createProcessor(new Map([['message', handler]]))
			expect(processor.hasEarlier('message', inChat(group, 'a@lid'))).toBe(false)
			processor.enqueue('message', inChat(group, 'a@lid'))
			processor.enqueue('message', inChat(group, 'a@lid'))
			processor.enqueue('message', inChat('b@lid'))

			expect(processor.hasEarlier('message', inChat(group, 'a@lid'))).toBe(true)
			expect(processor.hasEarlier('receipt', inChat(group, 'a@lid'))).toBe(false)
			expect(processor.hasEarlier('status', inChat(group, 'a@lid'))).toBe(false)
			// another person's key, and a direct chat, which has none
			expect(processor.hasEarlier('message', inChat(group, 'c@lid'))).toBe(false)
			expect(processor.hasEarlier('message', inChat('b@lid'))).toBe(false)

			finish.shift()!()
			await new Promise(r => setTimeout(r, 10))
			// the last one is being handled, no longer queued
			expect(processor.hasEarlier('message', inChat(group, 'a@lid'))).toBe(true)
			finish.shift()!()
			await new Promise(r => setTimeout(r, 10))
			expect(processor.hasEarlier('message', inChat(group, 'a@lid'))).toBe(false)
			finish.shift()!()
		})

		it.each([
			['was closed', false],
			['is still open', true]
		])('should leave messages to the next connection, but keep calls, when the socket %s', async (_name, isOpen) => {
			const processed: string[] = []
			let finish!: () => void
			const handler = async (node: BinaryNode) => {
				processed.push(node.attrs.id!)
				if (node.attrs.id === 'msg-1') await new Promise<void>(resolve => (finish = resolve))
			}

			const processor = createProcessor(
				new Map([
					['message', handler],
					['call', handler]
				])
			)
			const inGroup = (id: string) => {
				const node = makeNode(id)
				return { ...node, attrs: { ...node.attrs, from: '120363000000000001@g.us', participant: 'a@lid' } }
			}

			processor.enqueue('message', inGroup('msg-1'))
			processor.enqueue('message', inGroup('msg-2'))
			processor.enqueue('call', makeNode('call-1', 'call'))
			isWsOpen = isOpen
			processor.clearMessages()
			expect(processor.hasEarlier('message', inGroup('msg-3'))).toBe(true)
			finish()
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(isOpen ? ['msg-1', 'call-1'] : ['msg-1'])
			expect(processor.hasEarlier('message', inGroup('msg-3'))).toBe(false)
			// delivered again on the next connection
			isWsOpen = true
			processor.enqueue('message', inGroup('msg-2'))
			await new Promise(r => setTimeout(r, 10))
			expect(processed).toEqual(['msg-1', 'call-1', 'msg-2'])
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
})
