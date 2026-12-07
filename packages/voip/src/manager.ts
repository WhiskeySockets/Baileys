import { EventEmitter } from 'node:events'
import type { WASocket } from 'baileys'
import { createVoipHost, tapCallStanzas } from './baileys-host.js'
import { Call } from './call.js'
import type { RelayDialer } from './host.js'
import { createNodeDatachannelDialer } from './relay/node.js'
import { loadEngine, VoipEngine } from './wasm.js'

/** One offer, as the engine parsed it. */
interface WireAction {
	type: string
	call_id: string
	call_creator: string
	caller_pn?: string
	is_video?: boolean
	group_jid?: string
	reason?: string
}

interface WireCall {
	from: string
	stanza_id: string
	notify?: string
	offline: boolean
	action: WireAction
}

/** A call ringing on this device. Answer it with `accept()` or decline it with `reject()`. */
export class IncomingCall {
	/** @internal */
	constructor(
		private readonly manager: CallManager,
		private readonly wire: WireCall
	) {}

	get id(): string {
		return this.wire.action.call_id
	}

	/** The caller's device jid. */
	get from(): string {
		return this.wire.from
	}

	/** The caller's user jid (LID or PN). */
	get caller(): string {
		return this.wire.action.call_creator
	}

	/** The caller's phone number jid, when WhatsApp shared it. */
	get callerPn(): string | undefined {
		return this.wire.action.caller_pn
	}

	/** The caller's push name, when present. */
	get name(): string | undefined {
		return this.wire.notify
	}

	/** Answers and resolves with the call, in `Connecting` and then `Active`. */
	accept(): Promise<Call> {
		return this.manager.accept(this.id)
	}

	/** Declines the call on every device (Baileys' `rejectCall`). */
	reject(): Promise<void> {
		return this.manager.reject(this.id, this.from)
	}
}

export interface CallManagerOptions {
	/**
	 * Opens the link to WhatsApp's media relay. Defaults to node-datachannel (install it with
	 * `npm i node-datachannel`); in a browser pass `createBrowserDatachannelDialer()`.
	 */
	dialRelay?: RelayDialer
}

/**
 * Calls on one Baileys socket.
 *
 * Events: `incoming(call: IncomingCall)` for each call ringing on this device, `missed(callId)`
 * when an unanswered one stops ringing, and `error(error)`.
 */
export class CallManager extends EventEmitter {
	private engine: VoipEngine | undefined
	private readonly calls = new Map<string, Call>()
	private readonly pending = new Map<string, IncomingCall>()
	private readonly untap: () => void
	private readonly onConnection: (update: { connection?: string }) => void
	private readonly onCallEvent: (events: { id: string; status: string }[]) => void
	private queue: Promise<unknown> = Promise.resolve()
	private readonly ready: Promise<VoipEngine>

	/** @internal Use `createCallManager`. */
	constructor(
		private readonly sock: WASocket,
		options: CallManagerOptions = {}
	) {
		super()
		const host = createVoipHost(sock, options.dialRelay ?? createNodeDatachannelDialer())
		this.ready = loadEngine().then(() => (this.engine = new VoipEngine(host)))
		this.ready.catch(error => this.reportError(error))
		// Stanzas are ingested one at a time and in order, like the native client does.
		this.untap = tapCallStanzas(sock, stanza => {
			// A failure is reported and never blocks the stanzas after it.
			this.queue = this.queue.then(() => this.ingest(stanza)).catch(error => this.reportError(error))
		})
		this.onConnection = update => {
			if (update.connection !== 'close') return
			for (const call of this.calls.values()) call.connectionLost()
			this.engine?.disconnect()
		}

		this.onCallEvent = events => {
			for (const event of events) {
				if (event.status === 'ringing') this.calls.get(event.id)?.ringing()
			}
		}

		sock.ev.on('connection.update', this.onConnection)
		sock.ev.on('call', this.onCallEvent)
	}

	/** Calls currently set up or in progress, by call id. */
	get active(): ReadonlyMap<string, Call> {
		return this.calls
	}

	get(callId: string): Call | undefined {
		return this.calls.get(callId)
	}

	/**
	 * Calls `jid` (a PN or LID user jid). Resolves once the offer was sent, with the call in
	 * `Offering`; wait for `Active` with `entersState(call, CallStatus.Active, 30_000)`.
	 */
	async place(jid: string): Promise<Call> {
		const engine = await this.ready
		return this.track(new Call(await engine.call(jid), 'outgoing'))
	}

	/** @internal */
	async accept(callId: string): Promise<Call> {
		const engine = await this.ready
		if (!this.pending.delete(callId)) throw new Error(`Call ${callId} is not ringing`)
		return this.track(new Call(await engine.accept(callId), 'incoming'))
	}

	/** @internal */
	async reject(callId: string, from: string): Promise<void> {
		this.pending.delete(callId)
		this.engine?.forget(callId)
		await this.sock.rejectCall(callId, from)
	}

	/** Hangs up every call and stops listening to the socket. */
	async destroy(): Promise<void> {
		this.untap()
		this.sock.ev.off('connection.update', this.onConnection)
		this.sock.ev.off('call', this.onCallEvent)
		await Promise.allSettled([...this.calls.values()].map(call => call.hangup()))
		this.engine?.disconnect()
	}

	/** Emits `error` when someone listens, otherwise logs through the socket's logger. */
	private reportError(error: unknown): void {
		if (this.listenerCount('error')) this.emit('error', error)
		else this.sock.logger?.error({ err: error }, 'baileys-voip: call handling failed')
	}

	private track(call: Call): Call {
		this.calls.set(call.id, call)
		call.on('ended', () => this.calls.delete(call.id))
		call.refresh()
		return call
	}

	private async ingest(stanza: Uint8Array): Promise<void> {
		const engine = await this.ready
		let wire: WireCall | undefined
		try {
			wire = (await engine.ingest(stanza)) as WireCall | undefined
		} catch (error) {
			// Group and video calls are not handled by this package yet; Baileys still emits them.
			if (!/1:1 audio only/.test(String((error as Error)?.message))) this.reportError(error)
			return
		}

		if (!wire) return
		const { action } = wire
		const call = this.calls.get(action.call_id)
		if (call) {
			call.signal(action)
			return
		}

		if (action.type === 'offer') {
			const incoming = new IncomingCall(this, wire)
			this.pending.set(action.call_id, incoming)
			this.emit('incoming', incoming)
		} else if ((action.type === 'terminate' || action.type === 'reject') && this.pending.delete(action.call_id)) {
			this.emit('missed', action.call_id, action.reason)
		}
	}
}

export function createCallManager(sock: WASocket, options?: CallManagerOptions): CallManager {
	return new CallManager(sock, options)
}
