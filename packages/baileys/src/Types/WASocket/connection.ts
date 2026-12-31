import type { Boom } from '@hapi/boom'
import type { WebSocketClient } from '../../Socket/Client/websocket'
import type { makeEventBuffer } from '../../Utils/event-buffer'
import type { AuthenticationCreds, SignalKeyStoreWithRecordTransaction } from '../Auth'
import type { Contact } from '../Contact'
import type {
	ConnectionState,
	NewChatMessageCapInfo,
	NewChatThreadCapInfo,
	ReachoutTimelockState,
	SocketStatus
} from '../State'

/**
 * The event emitter on `sock.ev`: the usual `on`, `off` and `emit`, plus batching with `process()`,
 * `buffer()` and `flush()`.
 */
export type SocketEventEmitter = ReturnType<typeof makeEventBuffer>

/** Runs when a connection or the socket ends. `error` is what ended it. */
export type SocketEndHandler = (error: Error | undefined) => void | Promise<void>

/**
 * Connecting, logging in and out, and listening for events.
 *
 * @see https://baileys.wiki/concepts/connection
 */
export type WASocketConnection = {
	/** Always `'md'`, for multi-device. */
	type: 'md'

	/**
	 * Everything that happens on the account: messages, connection changes, group updates and more.
	 * See {@link BaileysEventMap} for the events and their payloads.
	 *
	 * @example
	 * ```ts
	 * sock.ev.on('messages.upsert', ({ messages, type }) => {
	 * 	if (type !== 'notify') return
	 * 	for (const message of messages) console.log(message.key, message.message)
	 * })
	 * ```
	 * @see https://baileys.wiki/concepts/events
	 */
	ev: SocketEventEmitter

	/**
	 * The WebSocket to WhatsApp. It emits every incoming stanza under names such as `CB:iq` or
	 * `CB:notification,type:picture`, for handling stanzas Baileys has no event for.
	 *
	 * @see https://baileys.wiki/advanced/custom-functionality
	 */
	ws: WebSocketClient

	/** The credentials and Signal keys in use. Save `creds` whenever `creds.update` fires. */
	authState: {
		/** The account's credentials. */
		creds: AuthenticationCreds
		/** The Signal key store, with transactions. */
		keys: SignalKeyStoreWithRecordTransaction
	}

	/** The logged-in account, or `undefined` until this device is linked. */
	user: Contact | undefined

	/** Where the socket is in its life. See {@link SocketStatus}. */
	readonly status: SocketStatus

	/**
	 * Reads the same value as {@link WASocketConnection.status | status}.
	 *
	 * @returns the current status
	 */
	getStatus: () => SocketStatus

	/**
	 * Connects to WhatsApp. Sockets connect on their own unless you create them with
	 * `autoConnect: false`.
	 *
	 * Calling it while connecting returns the same promise, and while open it resolves at once.
	 *
	 * @returns a promise that resolves once the connection is open and logged in
	 * @throws the error that closed the connection, if it closes first and no reconnect follows
	 * @throws `Boom` 428 if the socket was destroyed
	 */
	connect: () => Promise<void>

	/**
	 * Closes the connection but keeps the socket, so {@link WASocketConnection.connect | connect()}
	 * can open it again. Nothing reconnects until then.
	 *
	 * @param error - reported in `lastDisconnect`; defaults to a `Boom` 428 "Disconnected"
	 */
	disconnect: (error?: Error) => Promise<void>

	/**
	 * Closes the connection and releases the caches and listeners for good. The device stays linked,
	 * but this socket can't connect again.
	 *
	 * @param error - reported in `lastDisconnect`; defaults to a `Boom` 428 "Socket destroyed"
	 */
	destroy: (error?: Error) => Promise<void>

	/**
	 * Ends the connection and destroys the socket, as in earlier releases. Prefer
	 * {@link WASocketConnection.disconnect | disconnect()} to keep the socket, or
	 * {@link WASocketConnection.destroy | destroy()} to release it.
	 *
	 * @param error - reported in `lastDisconnect`; pass `undefined` for an intentional close
	 */
	end: (error: Error | undefined) => Promise<void>

	/**
	 * Unlinks this device from the account and closes the connection with
	 * `DisconnectReason.loggedOut`. The saved credentials stop working, so delete them afterwards.
	 *
	 * @param msg - the message of the error in `lastDisconnect`; defaults to "Intentional Logout"
	 */
	logout: (msg?: string) => Promise<void>

	/**
	 * Links this device with a code typed on the phone instead of a QR code. Wait for the first `qr` in
	 * `connection.update` before calling it; until then the socket isn't ready.
	 *
	 * @param phoneNumber - the account's number in international format, digits only
	 * @param customPairingCode - your own code, exactly 8 characters; a random one is used by default
	 * @returns the 8-character code to enter under Linked devices on the phone
	 * @throws `Boom` when WhatsApp refuses the request, for example after too many attempts
	 *
	 * @example
	 * ```ts
	 * let requested = false
	 * sock.ev.on('connection.update', async ({ qr }) => {
	 * 	if (!qr || requested) return
	 * 	requested = true
	 * 	console.log('Pairing code:', await sock.requestPairingCode('15551234567'))
	 * })
	 * ```
	 * @see https://baileys.wiki/authentication/pairing-code
	 */
	requestPairingCode: (phoneNumber: string, customPairingCode?: string) => Promise<string>

	/**
	 * Waits for a `connection.update` that passes a check.
	 *
	 * @param check - called with each update; return `true` to stop waiting
	 * @param timeoutMs - how long to wait; no limit by default
	 * @throws `Boom` 408 on a timeout, or the error that closed the connection
	 *
	 * @example
	 * ```ts
	 * await sock.waitForConnectionUpdate(async ({ connection }) => connection === 'open')
	 * ```
	 */
	waitForConnectionUpdate: (
		check: (update: Partial<ConnectionState>) => Promise<boolean | undefined>,
		timeoutMs?: number
	) => Promise<void>

	/**
	 * Waits until the WebSocket is open. This is earlier than being logged in: use
	 * {@link WASocketConnection.waitForConnectionUpdate | waitForConnectionUpdate()} for that.
	 *
	 * @throws `Boom` 428 if the WebSocket is closed or closes while waiting
	 */
	waitForSocketOpen: () => Promise<void>

	/**
	 * Runs a handler once, when the socket is released: on `end()`, `destroy()`, or any close of a
	 * socket that connects on its own.
	 *
	 * @param handler - the clean-up to run
	 */
	registerSocketEndHandler: (handler: SocketEndHandler) => void

	/**
	 * Runs a handler every time a connection ends, before `connection: 'close'` is emitted.
	 * Inside the handler, `end()`, `destroy()` and `disconnect()` can return before the connection has finished closing.
	 *
	 * With `autoConnect: false`, work that a finished handler left running, such as a timer, can call them while other
	 * connection-end handlers still run. These calls wait until the close is done, but for at most 10 seconds, and not if
	 * the socket is already being destroyed. An end handler can wait for that work, so the close may finish afterwards.
	 * The 10 seconds also apply to later calls from anything the handler started, such as a new connection.
	 *
	 * @param handler - the clean-up to run
	 */
	registerConnectionEndHandler: (handler: SocketEndHandler) => void

	/**
	 * Asks WhatsApp whether the account is restricted from starting new chats. Also emits the answer
	 * as `reachoutTimeLock` in `connection.update`.
	 *
	 * @returns whether a restriction is active, its kind, and when it ends
	 */
	fetchAccountReachoutTimelock: () => Promise<ReachoutTimelockState>

	/**
	 * Asks WhatsApp how many new chats the account may start in the current cycle.
	 *
	 * @returns the quota, how much of it is used, and when the cycle ends
	 */
	fetchNewChatMessageCap: () => Promise<NewChatMessageCapInfo>

	/**
	 * Asks WhatsApp how many new chats the account may start in this cycle, the way current versions of WhatsApp Web
	 * do. Use it to show the limit. WhatsApp doesn't apply this limit to every account, and can refuse the question.
	 *
	 * @returns the quota, how much of it is used, when the cycle ends, and the state of a subscription that raises it.
	 * What WhatsApp leaves empty is missing
	 * @throws `Boom` 502 if the answer is empty
	 */
	fetchNewChatThreadCap: () => Promise<NewChatThreadCapInfo>

	/**
	 * Logs an error with the place it came from. Baileys calls it for errors nobody is waiting for.
	 *
	 * @param err - the error
	 * @param msg - what was being done
	 */
	onUnexpectedError: (err: Error | Boom, msg: string) => void
}
