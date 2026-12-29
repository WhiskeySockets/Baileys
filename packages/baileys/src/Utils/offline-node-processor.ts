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
	/** the chat of a node, whose live nodes wait for the older ones. None if nothing has to wait for this node. */
	chatOf?: (type: MessageType, node: BinaryNode) => string | undefined
	/**
	 * told how many nodes wait, without live ones, whenever that changes, and whether a handler has just ended. 0 comes
	 * after the last one was handled.
	 */
	onBacklogChange?: (size: number, hasHandled: boolean) => void
}

/** The first nodes after a connect take much longer than later ones, so a turn of the event loop has a time limit too */
const MAX_TURN_MS = 10

/** How long a live node waits for the handler of an older one, which may never end */
const MAX_WAIT_MS = 10_000

/** How long a live node waits in all, also while the queue moves. Same as WhatsApp Web. */
const MAX_TOTAL_WAIT_MS = 5 * 60_000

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
	/** true once a live node has waited too long, until the running handler ends */
	let isStuck = false
	// Since the last break. They outlast the loop below: Bun handles each stanza of a socket read to its end before it
	// passes on the next one, so the loop can end after every node and would never take a break
	let processedInTurn = 0
	let workedMs = 0

	/** lets the queue go on while the handler of a live node still runs */
	let leaveLive: (() => void) | undefined

	/** how many nodes wait, without live ones. Counted, as a slow handler can let very many wait */
	let waiting = 0
	const tellBacklog = (hasHandled = false) => deps.onBacklogChange?.(waiting, hasHandled)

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
					current = next
					runningSince = startedAt
					try {
						await (next.work ? runLive(next) : nodeProcessor(node))
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					} finally {
						current = undefined
						runningSince = undefined
						isStuck = false
					}

					tellBacklog(true)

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

	/**
	 * Handles a live node in its turn. If that takes {@link MAX_WAIT_MS}, or the connection ends, the queue goes on
	 * without it: a live node that didn't have to wait can't hold up the queue either.
	 */
	const runLive = async ({ type, work }: OfflineNode) => {
		let timer: NodeJS.Timeout | undefined
		const isLeft = new Promise<void>(resolve => {
			leaveLive = resolve
			timer = setTimeout(() => {
				// `clear` comes next
				if (!deps.isWsOpen()) return
				// the next ones can wait for the same handler, and would take as long again, one after the other
				releaseLive()
				resolve()
			}, MAX_WAIT_MS)
		})
		// it can still fail after the queue has gone on
		const isDone = work!().catch(error => deps.onUnexpectedError(error, `processing ${type}`))
		try {
			await Promise.race([isDone, isLeft])
		} finally {
			clearTimeout(timer)
			leaveLive = undefined
		}
	}

	/**
	 * Forgets the nodes of a connection that ended, except those to keep. The server sends them again, as nothing answered
	 * them. Live nodes are handled at once, and before them the kept ones that they waited for.
	 */
	const clear = (isKept: (node: BinaryNode) => boolean) => {
		// a handler that still runs belongs to the last connection
		current = undefined
		leaveLive?.()
		nodes = nodes.filter(({ node, work }) => work || isKept(node))
		// from the last one, so the chats are those with a live node behind this one
		const liveChats = new Set<string | undefined>()
		for (const waitingNode of [...nodes].reverse()) {
			const { type, node, work } = waitingNode
			const chat = deps.chatOf?.(type, node)
			if (work) {
				liveChats.add(chat)
			} else if (liveChats.has(chat)) {
				waitingNode.work = async () => nodeProcessorMap.get(type)?.(node)
			}
		}

		releaseLive()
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
	 * Puts a live node at the end of the queue if an older one of its chat is not handled yet, so it holds up none that
	 * waited. It waits as long as older ones are being handled, but not after the end of the connection. Once the same
	 * handler has been running for {@link MAX_WAIT_MS}, or a live node has waited for {@link MAX_TOTAL_WAIT_MS}, none
	 * waits any more until that handler ends.
	 *
	 * @returns `false` if there is nothing to wait for, then nothing happens
	 */
	const enqueueBehind = (type: MessageType, node: BinaryNode, work: () => Promise<void>) => {
		if (isStuck || (!isProcessing && !nodes.length)) return false
		const chat = deps.chatOf?.(type, node)
		if (chat === undefined) return false
		if (![current, ...nodes].some(other => other && deps.chatOf?.(other.type, other.node) === chat)) return false

		const live: OfflineNode = { type, node, work }
		const waitingSince = performance.now()
		const giveUp = () => {
			// The connection is closing. `clear` handles this one next, after the older ones
			if (!deps.isWsOpen()) return
			const now = performance.now()
			// nothing runs while the queue takes a break, which can be long when many connections catch up
			const left = Math.min((runningSince ?? now) + MAX_WAIT_MS, waitingSince + MAX_TOTAL_WAIT_MS) - now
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
