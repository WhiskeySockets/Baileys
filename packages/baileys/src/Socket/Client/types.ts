import { captureRejectionSymbol, EventEmitter } from 'events'
import { URL } from 'url'
import type { SocketConfig } from '../../Types'

/**
 * The attributes that `CB:` listeners look at, by stanza tag, with '' for the first child. Only names with these have to
 * be made for a frame. All sockets share it, as they listen to nearly the same, and nothing is taken out again: one too
 * many only means that a few names are made for nothing. So that it can't grow forever, it is given up when there are
 * more than any bot needs, and every name is made from then on.
 */
const watchedAttributes = new Map<string, Set<string>>()
let watchedCount = 0
const MAX_WATCHED = 1_000
/** True once there were more, so that a frame needs all its names */
export let isEveryNameWatched = false

const NO_ATTRIBUTES: ReadonlySet<string> = new Set()

type Listener = Parameters<EventEmitter['on']>[1]

const noteListener = (event: string | symbol) => {
	if (isEveryNameWatched || typeof event !== 'string' || !event.startsWith('CB:')) return
	// CB:tag,attribute:value,child
	const tagEnd = event.indexOf(',')
	if (tagEnd < 0) return
	const tag = event.slice(3, tagEnd)
	const name = /[^:,]*/.exec(event.slice(tagEnd + 1))![0]
	const attributes = watchedAttributes.get(tag) ?? new Set()
	if (attributes.has(name)) return
	watchedAttributes.set(tag, attributes.add(name))
	if (++watchedCount > MAX_WATCHED) {
		isEveryNameWatched = true
		watchedAttributes.clear()
	}
}

/** The attributes of this stanza that a `CB:` listener may look at. `undefined` if it can be any. */
export const getWatchedAttributes = (tag: string): ReadonlySet<string> | undefined => {
	// a listener's name doesn't tell where a tag with a comma ends
	if (isEveryNameWatched || tag.includes(',')) return undefined
	return watchedAttributes.get(tag) ?? NO_ATTRIBUTES
}

export abstract class AbstractSocketClient extends EventEmitter {
	abstract get isOpen(): boolean
	abstract get isClosed(): boolean
	abstract get isClosing(): boolean
	abstract get isConnecting(): boolean

	/**
	 * Called when an async listener on this client rejects. Stanza listeners are async,
	 * and without this a rejection is unhandled, which ends the process on default Node.
	 */
	onListenerError?: (err: unknown, event: string | symbol) => void

	constructor(
		public url: URL,
		public config: SocketConfig
	) {
		super({ captureRejections: true })
		this.setMaxListeners(0)
	}

	// `once` and `prependOnceListener` go through these too
	override on(event: string | symbol, listener: Listener) {
		noteListener(event)
		return super.on(event, listener)
	}

	override addListener(event: string | symbol, listener: Listener) {
		noteListener(event)
		return super.addListener(event, listener)
	}

	override prependListener(event: string | symbol, listener: Listener) {
		noteListener(event)
		return super.prependListener(event, listener)
	}

	[captureRejectionSymbol](err: unknown, event: string | symbol) {
		if (this.onListenerError) {
			this.onListenerError(err, event)
		} else {
			this.emit('error', err)
		}
	}

	abstract connect(): void
	abstract close(): void
	abstract send(str: Uint8Array | string, cb?: (err?: Error) => void): boolean
}
