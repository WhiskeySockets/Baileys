import { captureRejectionSymbol, EventEmitter } from 'events'
import { URL } from 'url'
import type { SocketConfig } from '../../Types'

/**
 * The attributes that `CB:` listeners look at, by stanza tag, with '' for the first child. Only names with these have to
 * be made for a frame. All sockets share it, as they listen to nearly the same, and nothing is taken out again: one too
 * many only means that a few names are made for nothing.
 */
const watchedAttributes = new Map<string, Set<string>>()

const NO_ATTRIBUTES: ReadonlySet<string> = new Set()

const noteListener = (event: string | symbol) => {
	if (typeof event !== 'string' || !event.startsWith('CB:') || !event.includes(',')) return
	// CB:tag,attribute:value,child
	const [tag, attribute] = event.slice(3).split(',', 2) as [string, string]
	const attributes = watchedAttributes.get(tag) ?? new Set()
	watchedAttributes.set(tag, attributes.add(attribute.split(':', 1)[0]!))
}

/** The attributes of this stanza that a `CB:` listener may look at */
export const getWatchedAttributes = (tag: string): ReadonlySet<string> => watchedAttributes.get(tag) ?? NO_ATTRIBUTES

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
	override on(...args: Parameters<EventEmitter['on']>) {
		noteListener(args[0])
		return super.on(...args)
	}

	override addListener(...args: Parameters<EventEmitter['on']>) {
		noteListener(args[0])
		return super.addListener(...args)
	}

	override prependListener(...args: Parameters<EventEmitter['on']>) {
		noteListener(args[0])
		return super.prependListener(...args)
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
