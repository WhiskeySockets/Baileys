import type { BinaryNode } from '../WABinary'

export type MessageType = 'message' | 'status' | 'call' | 'receipt' | 'notification'

type OfflineNode = {
	type: MessageType
	node: BinaryNode
	/** only for live nodes: handles it, instead of the handler for its type */
	work?: () => Promise<void>
	/** only for live nodes: ends the wait */
	timer?: NodeJS.Timeout
}

export type OfflineNodeProcessorDeps = {
	isWsOpen: () => boolean
	onUnexpectedError: (error: Error, msg: string) => void
	yieldToEventLoop: () => Promise<void>
	/** Hands the messages of the nodes handled so far to the app. Called after every {@link EVENTS_BATCH_SIZE} nodes. */
	releaseEvents?: () => void
	/** told how many nodes wait, whenever that changes */
	onBacklogChange?: (size: number) => void
}

/** WhatsApp Web also asks for 200 at a time, and saves and shows them without waiting for the rest. */
const EVENTS_BATCH_SIZE = 200

/** The first nodes after a connect take much longer than later ones, so a turn of the event loop has a time limit too */
const MAX_TURN_MS = 10

/** How long a live node waits at most, as the handler of an older one may never end */
const MAX_WAIT_MS = 10_000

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
	/** the node that is being handled */
	let current: OfflineNode | undefined
	let processedSinceRelease = 0
	// Since the last break. They outlast the loop below: Bun handles each stanza of a socket read to its end before it
	// passes on the next one, so the loop can end after every node and would never take a break
	let processedInTurn = 0
	let workedMs = 0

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
			try {
				while (nodes.length && deps.isWsOpen()) {
					const next = nodes.shift()!
					const { type, node } = next

					clearTimeout(next.timer)
					const nodeProcessor = next.work ?? nodeProcessorMap.get(type)

					if (!nodeProcessor) {
						deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
						continue
					}

					const startedAt = performance.now()
					// before the handler, so `clear()` also takes back the node that is being handled
					processedSinceRelease++
					current = next
					try {
						await nodeProcessor(node)
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					} finally {
						current = undefined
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

					processedInTurn++
					workedMs += performance.now() - startedAt

					// Yield to event loop after processing a batch
					// This prevents blocking the event loop for too long when there are many offline nodes
					if (processedInTurn >= batchSize || workedMs >= MAX_TURN_MS) {
						processedInTurn = 0
						workedMs = 0
						await deps.yieldToEventLoop()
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
		const live = nodes.filter(({ work }) => work)
		nodes = nodes.filter(({ node, work }) => !work && isKept(node))
		processedSinceRelease = 0
		live.forEach(runNow)
		deps.onBacklogChange?.(nodes.length)
	}

	/** Handles a live node without its turn */
	const runNow = ({ type, work, timer }: OfflineNode) => {
		clearTimeout(timer)
		work!().catch(error => deps.onUnexpectedError(error, `processing ${type}`))
	}

	/**
	 * Puts a live node behind the last older one that is not handled yet. It waits {@link MAX_WAIT_MS} at the latest, and
	 * not after the end of the connection.
	 *
	 * @returns `false` if there is no older one, then nothing happens
	 */
	const enqueueBehind = (
		isOlder: (type: MessageType, node: BinaryNode) => boolean,
		type: MessageType,
		node: BinaryNode,
		work: () => Promise<void>
	) => {
		if (!isProcessing && !nodes.length) return false
		let place = nodes.length
		while (place && !isOlder(nodes[place - 1]!.type, nodes[place - 1]!.node)) place--
		if (!place && !(current && isOlder(current.type, current.node))) return false

		const live: OfflineNode = { type, node, work }
		live.timer = setTimeout(() => {
			nodes = nodes.filter(other => other !== live)
			runNow(live)
		}, MAX_WAIT_MS)
		nodes.splice(place, 0, live)
		return true
	}

	return { enqueue, enqueueBehind, start, clear }
}
