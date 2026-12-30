import { type BinaryNode, isJidGroup } from '../WABinary'

export type MessageType = 'message' | 'status' | 'call' | 'receipt' | 'notification'

type OfflineNode = {
	type: MessageType
	node: BinaryNode
	started?: boolean
	resume?: () => void
}

export type OfflineNodeProcessorDeps = {
	isWsOpen: () => boolean
	onUnexpectedError: (error: Error, msg: string) => void
	yieldToEventLoop: () => Promise<void>
}

/**
 * Creates a processor for offline stanza nodes that:
 * - Processes offline nodes in order and releases dependent live messages per sender
 * - Yields to the event loop periodically to avoid blocking
 * - Catches handler errors to prevent the processing loop from crashing
 */
export function makeOfflineNodeProcessor(
	nodeProcessorMap: Map<MessageType, (node: BinaryNode) => Promise<void>>,
	deps: OfflineNodeProcessorDeps,
	batchSize = 10
) {
	const nodes: OfflineNode[] = []
	// Insertion order includes the handler in progress, even after it leaves the offline queue.
	const senders = new Map<string, Set<OfflineNode>>()
	let isProcessing = false
	let processedInBatch = 0

	const isMessage = (type: MessageType) => type === 'message' || type === 'status'

	/** Names the sender key a message or status in a group may need. */
	const getSenderKey = (type: MessageType, { attrs: { from, participant } }: BinaryNode) =>
		isMessage(type) && participant && isJidGroup(from) ? `${from} ${participant}` : undefined

	/**
	 * Whether a live group message has to wait, because an earlier one that may bring its sender key is still in the
	 * queue or being handled. A status never waits: until it is acked, the server holds back all other chats.
	 */
	const hasEarlier = (type: MessageType, node: BinaryNode) => {
		const key = type === 'message' && senders.size ? getSenderKey(type, node) : undefined
		return !!key && senders.has(key)
	}

	/**
	 * Forgets the messages that were not started. For when the connection ends: they were not acked, so the server
	 * delivers them again on the next one, and handling both copies would repeat them. Other stanzas stay, as a call
	 * may have been acked on arrival.
	 */
	const clearMessages = () => {
		for (const item of nodes.splice(0)) {
			if (!isMessage(item.type)) nodes.push(item)
		}

		for (const [key, pending] of senders) {
			for (const item of pending) {
				if (!item.started) {
					pending.delete(item)
					item.resume?.()
				}
			}

			if (!pending.size) senders.delete(key)
		}
	}

	const processItem = async (item: OfflineNode) => {
		const { type, node } = item
		const key = getSenderKey(type, node)
		const pending = key ? senders.get(key) : undefined
		if (pending && pending.values().next().value !== item) {
			await new Promise<void>(resolve => (item.resume = resolve))
			if (!pending.has(item)) return
		}

		item.started = true
		try {
			if (item.resume && !deps.isWsOpen()) return
			const handler = nodeProcessorMap.get(type)
			if (!handler) {
				deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
				return
			}

			await handler(node)
		} catch (err) {
			deps.onUnexpectedError(err as Error, `processing ${node.attrs.offline ? 'offline' : 'live'} ${type}`)
		} finally {
			// Yield before waking the next sender item so a live backlog cannot drain in one turn.
			try {
				if (++processedInBatch >= batchSize) {
					processedInBatch = 0
					await deps.yieldToEventLoop()
				}
			} finally {
				if (key && pending) {
					pending.delete(item)
					if (!pending.size) senders.delete(key)
					else pending.values().next().value?.resume?.()
				}
			}
		}
	}

	const startQueue = () => {
		if (isProcessing || !nodes.length) {
			return
		}

		isProcessing = true

		const promise = async () => {
			try {
				while (nodes.length && deps.isWsOpen()) {
					await processItem(nodes.shift()!)
				}
			} finally {
				isProcessing = false
			}
		}

		promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
	}

	const enqueue = (type: MessageType, node: BinaryNode) => {
		const item = { type, node }
		const key = getSenderKey(type, node)
		if (key) {
			const pending = senders.get(key) ?? new Set<OfflineNode>()
			pending.add(item)
			senders.set(key, pending)
			// A dependent live message waits only for its sender, never for unrelated offline handlers.
			if (type === 'message' && !node.attrs.offline && pending.size > 1) {
				void processItem(item).catch(error => deps.onUnexpectedError(error, 'processing live message'))
				startQueue()
				return
			}
		}

		nodes.push(item)
		startQueue()
	}

	return { enqueue, hasEarlier, clearMessages }
}
