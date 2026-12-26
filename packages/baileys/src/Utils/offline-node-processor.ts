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
	/** Hands the messages of the nodes handled so far to the app. Called after every {@link EVENTS_BATCH_SIZE} nodes. */
	releaseEvents?: () => void
	/** told how many nodes wait, whenever one is added or handled */
	onBacklogChange?: (size: number) => void
}

/** WhatsApp Web also asks for 200 at a time, and saves and shows them without waiting for the rest. */
const EVENTS_BATCH_SIZE = 200

/** The first nodes after a connect take much longer than later ones, so a turn of the event loop has a time limit too */
const MAX_TURN_MS = 10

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
	let nodes: OfflineNode[] = []
	let isProcessing = false
	let processedSinceRelease = 0

	const enqueue = (type: MessageType, node: BinaryNode) => {
		nodes.push({ type, node })
		deps.onBacklogChange?.(nodes.length)
		start()
	}

	/** Handles the nodes that wait. Does nothing if that is going on already. */
	const start = () => {
		if (isProcessing || !nodes.length) {
			return
		}

		isProcessing = true

		const promise = async () => {
			let processedInBatch = 0
			let turnStartedAt = performance.now()

			try {
				while (nodes.length && deps.isWsOpen()) {
					const { type, node } = nodes.shift()!

					const nodeProcessor = nodeProcessorMap.get(type)

					if (!nodeProcessor) {
						deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
						continue
					}

					// before the handler, so `clear()` also takes back the node that is being handled
					processedSinceRelease++
					try {
						await nodeProcessor(node)
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					}

					if (processedSinceRelease >= EVENTS_BATCH_SIZE) {
						processedSinceRelease = 0
						try {
							deps.releaseEvents?.()
						} catch (err) {
							deps.onUnexpectedError(err as Error, 'handing over offline events')
						}
					}

					deps.onBacklogChange?.(nodes.length)

					processedInBatch++

					// Yield to event loop after processing a batch
					// This prevents blocking the event loop for too long when there are many offline nodes
					if (processedInBatch >= batchSize || performance.now() - turnStartedAt >= MAX_TURN_MS) {
						processedInBatch = 0
						await deps.yieldToEventLoop()
						turnStartedAt = performance.now()
					}
				}
			} finally {
				isProcessing = false
			}
		}

		promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
	}

	/** Forgets the nodes of a connection that ended, except those to keep. The server sends them again, as nothing answered them */
	const clear = (isKept: (node: BinaryNode) => boolean) => {
		nodes = nodes.filter(({ node }) => isKept(node))
		processedSinceRelease = 0
	}

	return { enqueue, start, clear }
}
