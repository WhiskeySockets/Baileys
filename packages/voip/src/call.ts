import { EventEmitter } from 'node:events'
import type { AudioPlayer, FrameSink } from './player.js'
import { CallReceiver } from './receiver.js'
import type { WasmCall } from './wasm.js'

export enum CallStatus {
	/** Outgoing: the offer is out, no device is ringing yet. */
	Offering = 'offering',
	/** Outgoing: the peer's devices are ringing. */
	Ringing = 'ringing',
	/** Answered; the media relay is being set up. */
	Connecting = 'connecting',
	/** Audio flows both ways. */
	Active = 'active',
	Ended = 'ended'
}

export type CallEndReason =
	| { by: 'local' }
	| { by: 'peer'; reason?: string }
	| { by: 'media'; reason: string; detail?: string }
	/** The Baileys socket closed. */
	| { by: 'connection' }

export interface CallState {
	status: CallStatus
	/** Set once `status` is `Ended`. */
	endReason?: CallEndReason
}

export interface CallStats {
	codec: 'mlow'
	rtpReceived: number
	audioFramesDecoded: number
	audioFramesDelivered: number
	audioFramesConcealed: number
	srtpUnprotectFailed: number
	inboundDropped: number
	sinkDropped: number
	/** Microphone frames dropped because the engine queue was full. */
	framesDropped: number
}

/**
 * A 1:1 voice call. Mirrors discord.js' VoiceConnection: a status with `stateChange`, a player
 * subscription for outgoing audio and a receiver for incoming audio.
 *
 * Events: `stateChange(oldState, newState)`, one event per status name with the same arguments,
 * and `error(error)`.
 */
export class Call extends EventEmitter {
	readonly receiver: CallReceiver
	private current: CallState
	private player: AudioPlayer | undefined
	private framesDropped = 0
	private localHangup = false
	private hangingUp: Promise<void> | undefined
	private peerReason: string | undefined
	private mediaClose: { reason: string; detail?: string } | undefined
	private lostConnection = false
	private eventsDrained = false
	private readonly sink: FrameSink = {
		ready: () => this.current.status === CallStatus.Active,
		writeFrame: frame => {
			if (!this.wasm.pushPcm(frame)) this.framesDropped++
		}
	}

	/** @internal */
	constructor(
		private readonly wasm: WasmCall,
		readonly direction: 'outgoing' | 'incoming'
	) {
		super()
		this.receiver = new CallReceiver(() => this.peer)
		this.current = { status: direction === 'outgoing' ? CallStatus.Offering : CallStatus.Connecting }
		void this.pumpEvents()
		void this.pumpAudio()
		void this.wasm.waitEnded().then(() => this.refresh())
	}

	get id(): string {
		return this.wasm.id
	}

	/** The other side's user jid (LID once known). */
	get peer(): string {
		return this.wasm.peer
	}

	get state(): CallState {
		return this.current
	}

	get status(): CallStatus {
		return this.current.status
	}

	get muted(): boolean {
		return this.wasm.isMuted()
	}

	/** Plays `player` into this call. A call has at most one player; subscribing replaces it. */
	subscribe(player: AudioPlayer): { player: AudioPlayer; unsubscribe(): void } {
		this.player?.unsubscribe(this.sink)
		this.player = player
		player.subscribe(this.sink)
		return {
			player,
			unsubscribe: () => {
				if (this.player !== player) return
				player.unsubscribe(this.sink)
				this.player = undefined
			}
		}
	}

	/** Mutes the microphone side and tells the peer, like the mute button in the app. */
	async setMuted(muted: boolean): Promise<void> {
		await this.wasm.setMuted(muted)
	}

	stats(): CallStats {
		return { codec: 'mlow', ...(this.wasm.stats() as Omit<CallStats, 'codec' | 'framesDropped'>), framesDropped: this.framesDropped }
	}

	/** Hangs up. Safe to call more than once, also concurrently. */
	hangup(): Promise<void> {
		if (this.current.status === CallStatus.Ended) return Promise.resolve()
		this.hangingUp ??= (async () => {
			this.localHangup = true
			await this.wasm.terminate()
			this.end({ by: 'local' })
		})()
		return this.hangingUp
	}

	/** Alias of `hangup()`, for discord.js muscle memory. */
	destroy(): Promise<void> {
		return this.hangup()
	}

	/** @internal A signaling stanza for this call arrived. */
	signal(action: { type: string; reason?: string }): void {
		// A `busy` or `enc` reject comes from one device; the others keep ringing.
		if (action.type === 'terminate') this.peerReason = action.reason ?? 'terminate'
		if (action.type === 'reject' && !action.reason) this.peerReason = 'declined'
		this.refresh()
	}

	/** @internal WhatsApp reported the peer's device ringing. */
	ringing(): void {
		if (this.direction === 'outgoing' && this.current.status === CallStatus.Offering) this.setStatus(CallStatus.Ringing)
	}

	/** @internal The socket closed; the engine is ending every call locally. */
	connectionLost(): void {
		this.lostConnection = true
	}

	/** @internal Re-reads the engine's phase. */
	refresh(): void {
		if (this.current.status === CallStatus.Ended) return
		const phase = this.wasm.phase()
		switch (phase) {
			case 'calling':
				return this.setStatus(this.direction === 'outgoing' ? CallStatus.Offering : CallStatus.Connecting)
			case 'ringing':
				return this.setStatus(this.direction === 'outgoing' ? CallStatus.Ringing : CallStatus.Connecting)
			case 'connecting':
				return this.setStatus(CallStatus.Connecting)
			case 'active':
				return this.setStatus(this.wasm.mediaConnected() ? CallStatus.Active : CallStatus.Connecting)
			default:
				return this.endedByEngine()
		}
	}

	/**
	 * The engine says the call is over. The reason comes from what we saw: a local hangup, a peer
	 * terminate, a closed socket, or a media failure (which arrives on the event stream, so wait for
	 * that stream to drain before blaming the peer).
	 */
	private endedByEngine(): void {
		if (this.localHangup) return this.end({ by: 'local' })
		if (this.lostConnection) return this.end({ by: 'connection' })
		if (this.peerReason) return this.end({ by: 'peer', reason: this.peerReason })
		if (this.mediaClose) return this.end({ by: 'media', ...this.mediaClose })
		if (!this.eventsDrained) {
			// The event stream ends with the call; this is only a backstop.
			setTimeout(() => {
				this.eventsDrained = true
				this.refresh()
			}, 1_000).unref?.()
			return
		}

		this.end({ by: 'peer' })
	}

	private setStatus(status: CallStatus): void {
		if (this.current.status === status) return
		const previous = this.current
		this.current = { status }
		this.emit('stateChange', previous, this.current)
		this.emit(status, previous, this.current)
	}

	private end(reason: CallEndReason): void {
		if (this.current.status === CallStatus.Ended) return
		const previous = this.current
		this.current = { status: CallStatus.Ended, endReason: reason }
		this.player?.unsubscribe(this.sink)
		this.player = undefined
		this.receiver.close()
		this.emit('stateChange', previous, this.current)
		this.emit(CallStatus.Ended, previous, this.current)
	}

	private async pumpEvents(): Promise<void> {
		for (;;) {
			const event = (await this.wasm.nextEvent()) as { type: string; reason?: string; detail?: string } | undefined
			if (!event) break
			switch (event.type) {
				case 'mediaConnected':
					this.refresh()
					break
				case 'closed':
					if (event.reason !== 'local') {
						this.mediaClose = { reason: event.reason ?? 'unknown', detail: event.detail }
						if (!this.localHangup && !this.peerReason && !this.lostConnection) this.end({ by: 'media', ...this.mediaClose })
					}

					break
				case 'relayAllocateFailed':
				case 'relayAllocateTimedOut':
				case 'mediaSetupFailed':
				case 'relayReconnectTimedOut':
					// Without an 'error' listener the failure still ends the call through 'closed'.
					if (this.listenerCount('error')) {
						this.emit('error', new Error(`call media failed: ${event.type}${event.reason ? ` (${event.reason})` : ''}`))
					}
					break
			}

			this.emit('debug', event)
		}

		this.eventsDrained = true
		this.refresh()
	}

	private async pumpAudio(): Promise<void> {
		for (;;) {
			const frame = await this.wasm.pullPcm()
			if (!frame) break
			this.receiver.frame(frame)
		}
	}
}
