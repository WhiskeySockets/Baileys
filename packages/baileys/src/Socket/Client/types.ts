import { captureRejectionSymbol, EventEmitter } from 'events'
import { URL } from 'url'
import type { SocketConfig } from '../../Types'

export abstract class AbstractSocketClient extends EventEmitter {
	abstract get isOpen(): boolean
	abstract get isClosed(): boolean
	abstract get isClosing(): boolean
	abstract get isConnecting(): boolean

	/**
	 * Bytes this connection has received, including those of a message that is not complete yet.
	 * `undefined` if the runtime doesn't tell, as on Bun.
	 */
	get bytesReceived(): number | undefined {
		return undefined
	}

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
