import type { Agent, AgentOptions } from 'https'
import type { Socket } from 'net'
import WebSocket from 'ws'
import { DEFAULT_ORIGIN } from '../../Defaults'
import { toHeaderRecord } from '../../Utils/headers'
import { AbstractSocketClient } from './types'

/** First Bun release whose built-in `ws` connects through the given agent */
const MIN_BUN_FOR_WS_AGENT = [1, 4, 4]

/**
 * Bun swaps the `ws` package for its own. Before 1.4.4 that one skipped the agent without an
 * error, so a SOCKS proxy was bypassed and the server saw the machine's own address.
 */
const assertAgentIsHonored = (bunVersion: string | undefined) => {
	if (!bunVersion) {
		return
	}

	const version = bunVersion.split(/[.-]/).map(Number)
	for (const [i, min] of MIN_BUN_FOR_WS_AGENT.entries()) {
		const part = version[i] ?? 0
		if (part > min) return
		if (part < min) {
			throw new Error(
				`Bun ${bunVersion} ignores the WebSocket \`agent\`, so the connection would skip your proxy. Update to Bun ${MIN_BUN_FOR_WS_AGENT.join('.')} or later.`
			)
		}
	}
}

/**
 * Bun's `ws` also ignores how a plain agent was told to connect, but takes the same settings as
 * socket options. On Node they are the values the agent applies anyway.
 */
const getAgentConnectOptions = (agent: Agent | undefined) => {
	const { localAddress, lookup, family } = (agent?.options ?? {}) as AgentOptions
	return {
		...(localAddress === undefined ? {} : { localAddress }),
		...(lookup === undefined ? {} : { lookup }),
		...(family === undefined ? {} : { family })
	}
}

const CLOSE_GRACE_MS = 2_000

export class WebSocketClient extends AbstractSocketClient {
	protected socket: WebSocket | null = null
	/** the socket that this side closed while it still worked */
	private closedHere: WebSocket | undefined
	/** the last connection failed, and its socket is already gone */
	private hadFailed = false

	constructor(...args: ConstructorParameters<typeof AbstractSocketClient>) {
		super(...args)
		// refused here rather than in connect(), so that makeWASocket fails before it sets anything up
		if (this.config.agent) {
			assertAgentIsHonored(process.versions.bun)
		}
	}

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
	override get hasFailed(): boolean {
		const socket = this.socket
		if (!socket) return this.hadFailed
		if (socket === this.closedHere) return false
		// On Node a failed write shows on the TCP socket before the WebSocket reports it. Bun has no such property.
		const { _socket: tcp } = socket as unknown as { _socket?: Socket | null }
		return socket.readyState !== WebSocket.OPEN || tcp?.writable === false
	}

	connect() {
		if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
			return
		}

		// a previous connection that already closed: stop forwarding its events
		this.socket?.removeAllListeners()
		this.hadFailed = false

		this.socket = new WebSocket(this.url, {
			...getAgentConnectOptions(this.config.agent),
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
		const socket = this.socket
		if (!socket) {
			return
		}

		this.hadFailed = this.hasFailed

		if (socket.readyState === WebSocket.CLOSED) {
			if (this.socket === socket) {
				this.socket = null
			}

			return
		}

		if (socket.readyState === WebSocket.OPEN) {
			this.closedHere = socket
		}

		await new Promise<void>(resolve => {
			let settled = false
			const finish = () => {
				if (settled) {
					return
				}

				settled = true
				clearTimeout(graceTimer)
				socket.off('close', finish)
				resolve()
			}

			// ws waits 30s for a peer's close frame before force-closing; on a half-open
			// TCP connection that stalls end()/reconnect for 30s. Terminate after a short grace window.
			const graceTimer = setTimeout(() => {
				socket.terminate()
				if (socket.readyState === WebSocket.CLOSED) {
					finish()
				}
			}, CLOSE_GRACE_MS)
			graceTimer.unref?.()

			socket.once('close', finish)
			socket.close()

			if (socket.readyState === WebSocket.CLOSED) {
				finish()
			}
		})

		if (this.socket === socket) {
			this.socket = null
		}

		if (this.closedHere === socket) {
			this.closedHere = undefined
		}
	}
	send(str: string | Uint8Array, cb?: (err?: Error) => void): boolean {
		if (!this.socket) {
			cb?.(new Error('WebSocket is not open'))
			return false
		}

		this.socket.send(str, cb)

		return true
	}
}
