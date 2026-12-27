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
	/**
	 * Hands the events of the nodes handled so far to the app. Called after every {@link EVENTS_BATCH_SIZE} nodes, or
	 * after {@link EVENTS_INTERVAL_MS} if that comes first.
	 */
	releaseEvents?: () => void
	/** told how many nodes wait, without live ones, whenever that changes. 0 comes after the last one was handled. */
	onBacklogChange?: (size: number) => void
	/** Called when no node waits any more */
	onEmpty?: () => void
}

/** WhatsApp Web also asks for 200 at a time, and saves and shows them without waiting for the rest. */
const EVENTS_BATCH_SIZE = 200

/** With a slow key store 200 can take seconds. The event buffer sends its events as often as this, too */
const EVENTS_INTERVAL_MS = 100

/** The first nodes after a connect take much longer than later ones, so a turn of the event loop has a time limit too */
const MAX_TURN_MS = 10

/** How long a live node waits for the handler of an older one, which may never end */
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
	/** when the handler that is running began, also if its connection has ended since */
	let runningSince: number | undefined
	/** true once a live node has waited for the same handler all the time, until that one ends */
	let isStuck = false
	let processedSinceRelease = 0
	/** when the first of them came to its turn */
	let countingSince = 0
	// Since the last break. They outlast the loop below: Bun handles each stanza of a socket read to its end before it
	// passes on the next one, so the loop can end after every node and would never take a break
	let processedInTurn = 0
	let workedMs = 0

	/** how many nodes wait, without live ones. Counted, as a slow handler can let very many wait */
	let waiting = 0
	const tellBacklog = () => deps.onBacklogChange?.(waiting)

	const enqueue = (type: MessageType, node: BinaryNode) => {
		nodes.push({ type, node })
		waiting++
		tellBacklog()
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
					if (!next.work) waiting--
					const nodeProcessor = next.work ?? nodeProcessorMap.get(type)

					if (!nodeProcessor) {
						deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
						continue
					}

					const startedAt = performance.now()
					// before the handler, so `clear()` also takes back the node that is being handled
					if (!processedSinceRelease++) countingSince = startedAt
					current = next
					runningSince = startedAt
					try {
						await nodeProcessor(node)
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					} finally {
						current = undefined
						runningSince = undefined
						isStuck = false
					}

					if (processedSinceRelease >= EVENTS_BATCH_SIZE || performance.now() - countingSince >= EVENTS_INTERVAL_MS) {
						processedSinceRelease = 0
						try {
							deps.releaseEvents?.()
						} catch (err) {
							deps.onUnexpectedError(err as Error, 'handing over offline events')
						}
					}

					tellBacklog()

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

			if (!nodes.length) deps.onEmpty?.()
		}

		promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
	}

	/** Forgets the nodes of a connection that ended, except those to keep. The server sends them again, as nothing answered them */
	const clear = (isKept: (node: BinaryNode) => boolean) => {
		// a handler that still runs belongs to the last connection
		current = undefined
		processedSinceRelease = 0
		releaseLive()
		nodes = nodes.filter(({ node }) => isKept(node))
		waiting = nodes.length
		tellBacklog()
	}

	/** Handles all live nodes that wait, in their order */
	const releaseLive = () => {
		const live = nodes.filter(({ work }) => work)
		nodes = nodes.filter(({ work }) => !work)
		live.forEach(runNow)
	}

	/** Handles a live node without its turn */
	const runNow = ({ type, work, timer }: OfflineNode) => {
		clearTimeout(timer)
		work!().catch(error => deps.onUnexpectedError(error, `processing ${type}`))
	}

	/**
	 * Puts a live node at the end of the queue if an older one is not handled yet, so it holds up none that waited. It
	 * waits as long as older ones are being handled, but not after the end of the connection. Once the same handler has
	 * been running for {@link MAX_WAIT_MS}, no live node waits any more until that one ends.
	 *
	 * @returns `false` if there is nothing to wait for, then nothing happens
	 */
	const enqueueBehind = (
		isOlder: (type: MessageType, node: BinaryNode) => boolean,
		type: MessageType,
		node: BinaryNode,
		work: () => Promise<void>
	) => {
		if (isStuck || (!isProcessing && !nodes.length)) return false
		if (![current, ...nodes].some(other => other && isOlder(other.type, other.node))) return false

		const live: OfflineNode = { type, node, work }
		const giveUp = () => {
			// nothing runs while the queue takes a break, which can be long when many connections catch up
			const left = runningSince === undefined ? MAX_WAIT_MS : runningSince + MAX_WAIT_MS - performance.now()
			// a queue that has stopped doesn't get to this one
			if (isProcessing && left > 0) {
				live.timer = setTimeout(giveUp, left)
				return
			}

			isStuck = true
			releaseLive()
		}

		live.timer = setTimeout(giveUp, MAX_WAIT_MS)
		nodes.push(live)
		return true
	}

	return { enqueue, enqueueBehind, start, clear }
}
