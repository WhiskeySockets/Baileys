import type { BinaryNode } from '../WABinary'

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
	/** how many messages of each chat are not done yet */
	const messagesLeft = new Map<string, number>()
	let isProcessing = false

	const isMessage = (type: MessageType) => type === 'message' || type === 'status'

	const countMessage = (type: MessageType, node: BinaryNode, change: 1 | -1) => {
		const chat = node.attrs.from
		if (!chat || !isMessage(type)) return
		const left = (messagesLeft.get(chat) ?? 0) + change
		if (left) messagesLeft.set(chat, left)
		else messagesLeft.delete(chat)
	}

	/** Whether an earlier message of the same chat is still in the queue or being handled. */
	const hasEarlier = (type: MessageType, node: BinaryNode) =>
		messagesLeft.size > 0 && isMessage(type) && messagesLeft.has(node.attrs.from!)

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

	return { enqueue, hasEarlier }
}
