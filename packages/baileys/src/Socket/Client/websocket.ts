import WebSocket from 'ws'
import { DEFAULT_ORIGIN } from '../../Defaults'
import { toHeaderRecord } from '../../Utils/headers'
import { AbstractSocketClient } from './types'

export class WebSocketClient extends AbstractSocketClient {
	protected socket: WebSocket | null = null

	get isOpen(): boolean {
		return this.socket?.readyState === WebSocket.OPEN
	}
	get isClosed(): boolean {
		return this.socket === null || this.socket?.readyState === WebSocket.CLOSED
	}
	get isClosing(): boolean {
		return this.socket === null || this.socket?.readyState === WebSocket.CLOSING
	}
	get isConnecting(): boolean {
		return this.socket?.readyState === WebSocket.CONNECTING
	}

	connect() {
		if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
			return
		}

		// a previous connection that already closed: stop forwarding its events
		this.socket?.removeAllListeners()

		this.socket = new WebSocket(this.url, {
			origin: DEFAULT_ORIGIN,
			headers: toHeaderRecord(this.config.options?.headers),
			handshakeTimeout: this.config.connectTimeoutMs,
			timeout: this.config.connectTimeoutMs,
			agent: this.config.agent
		})

		this.socket.setMaxListeners(0)

		// 'unexpected-response' is deliberately not forwarded: ws only aborts the handshake
		// (and emits 'error' + 'close') when nothing listens to it, so re-emitting it would
		// leave a non-101 upgrade stuck in CONNECTING forever
		const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong']

		for (const event of events) {
			this.socket?.on(event, (...args: any[]) => this.emit(event, ...args))
		}
	}

	async close() {
		if (!this.socket) {
			return
		}

		if (this.socket.readyState === WebSocket.CLOSED) {
			this.socket = null
			return
		}

		const closePromise = new Promise<void>(resolve => {
			this.socket?.once('close', resolve)
		})

		this.socket.close()

		await closePromise

		this.socket = null
	}
	send(str: string | Uint8Array, cb?: (err?: Error) => void): boolean {
		this.socket?.send(str, cb)

		return Boolean(this.socket)
	}
}
