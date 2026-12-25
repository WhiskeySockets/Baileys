import { type BinaryNode, isJidGroup } from '../WABinary'

export type MessageType = 'message' | 'status' | 'call' | 'receipt' | 'notification'

type OfflineNode = {
	type: MessageType
	node: BinaryNode
}

export type OfflineNodeProcessorDeps = {
	isWsOpen: () => boolean
	onUnexpectedError: (error: Error, msg: string) => void
	yieldToEventLoop: () => Promise<void>
}

/**
 * Creates a processor for offline stanza nodes that:
 * - Queues nodes for sequential processing
 * - Yields to the event loop periodically to avoid blocking
 * - Catches handler errors to prevent the processing loop from crashing
 */
export function makeOfflineNodeProcessor(
	nodeProcessorMap: Map<MessageType, (node: BinaryNode) => Promise<void>>,
	deps: OfflineNodeProcessorDeps,
	batchSize = 10
) {
	const nodes: OfflineNode[] = []
	/** how many messages and statuses of each group member are not done yet */
	const messagesLeft = new Map<string, number>()
	let isProcessing = false

	const isMessage = (type: MessageType) => type === 'message' || type === 'status'

	/** Names the sender key a message or status in a group may need. */
	const getSenderKey = (type: MessageType, { attrs: { from, participant } }: BinaryNode) =>
		isMessage(type) && participant && isJidGroup(from) ? `${from} ${participant}` : undefined

	const countMessage = (type: MessageType, node: BinaryNode, change: 1 | -1) => {
		const key = getSenderKey(type, node)
		if (!key) return
		const left = (messagesLeft.get(key) ?? 0) + change
		if (left) messagesLeft.set(key, left)
		else messagesLeft.delete(key)
	}

	/**
	 * Whether a live group message has to wait, because an earlier one that may bring its sender key is still in the
	 * queue or being handled. A status never waits: until it is acked, the server holds back all other chats.
	 */
	const hasEarlier = (type: MessageType, node: BinaryNode) => {
		const key = type === 'message' && messagesLeft.size ? getSenderKey(type, node) : undefined
		return !!key && messagesLeft.has(key)
	}

	/**
	 * Forgets the messages that were not started. For when the connection ends: they were not acked, so the server
	 * delivers them again on the next one, and handling both copies would repeat them. Other stanzas stay, as a call
	 * may have been acked on arrival.
	 */
	const clearMessages = () => {
		for (const { type, node } of nodes.splice(0)) {
			if (isMessage(type)) countMessage(type, node, -1)
			else nodes.push({ type, node })
		}
	}

	const enqueue = (type: MessageType, node: BinaryNode) => {
		nodes.push({ type, node })
		countMessage(type, node, 1)

		if (isProcessing) {
			return
		}

		isProcessing = true

		const promise = async () => {
			let processedInBatch = 0

			try {
				while (nodes.length && deps.isWsOpen()) {
					const { type, node } = nodes.shift()!

					const nodeProcessor = nodeProcessorMap.get(type)

					if (!nodeProcessor) {
						countMessage(type, node, -1)
						deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
						continue
					}

					try {
						await nodeProcessor(node)
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					} finally {
						countMessage(type, node, -1)
					}

					processedInBatch++

					// Yield to event loop after processing a batch
					// This prevents blocking the event loop for too long when there are many offline nodes
					if (processedInBatch >= batchSize) {
						processedInBatch = 0
						await deps.yieldToEventLoop()
					}
				}
			} finally {
				isProcessing = false
			}
		}

		promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
	}

	return { enqueue, hasEarlier, clearMessages }
}
