/**
 * Draft public API of @whiskeysockets/baileys-voip (types only, nothing implemented).
 * See ../DESIGN.md.
 */
import type { EventEmitter } from 'node:events'
import type { Readable } from 'node:stream'

/** Mirrors whatsapp-rust `CallPhase`, minus `Idle`. */
export enum CallStatus {
	Offering = 'offering',
	Ringing = 'ringing',
	Connecting = 'connecting',
	Active = 'active',
	Ended = 'ended'
}

export type CallEndReason =
	| { by: 'local' }
	| { by: 'peer'; reason?: 'busy' | 'declined' | 'timeout' }
	| { by: 'elsewhere'; reason: 'accepted_elsewhere' | 'rejected_elsewhere' }
	| { by: 'media'; reason: 'relay_disconnected' | 'send_failed' | 'setup_failed' | 'relay_allocate_failed' }

export interface CallState {
	status: CallStatus
	/** Set when `status` is `Ended`. */
	endReason?: CallEndReason
}

export interface CallStats {
	codec: 'mlow' | 'opus'
	relay?: { address: string; port: number }
	rttMs?: number
	jitterMs?: number
	packetsLost: number
	packetsSent: number
	packetsReceived: number
}

export interface Call extends EventEmitter {
	readonly id: string
	/** The other party, as a LID or PN jid. */
	readonly peer: string
	readonly direction: 'outgoing' | 'incoming'
	readonly state: CallState
	readonly receiver: CallReceiver
	/** Plays `player` into the call. Returns a handle whose `unsubscribe()` stops it. */
	subscribe(player: AudioPlayer): { unsubscribe(): void }
	mute(muted: boolean): void
	stats(): CallStats
	/** Hangs up and releases the relay and the engine. */
	destroy(): Promise<void>
	on(event: 'stateChange', listener: (oldState: CallState, newState: CallState) => void): this
	on(event: 'error', listener: (error: Error) => void): this
}

export interface CallReceiver extends EventEmitter {
	/** Audio from `jid` as PCM (s16le, mono, 16 kHz). */
	subscribe(jid: string, options?: { end?: { behavior: 'manual' } | { behavior: 'afterSilence'; durationMs: number } }): Readable
	readonly speaking: EventEmitter & {
		on(event: 'start' | 'end', listener: (jid: string) => void): unknown
	}
}

export interface IncomingCall {
	readonly id: string
	readonly from: string
	readonly isVideo: boolean
	readonly isGroup: boolean
	accept(options?: CallOptions): Promise<Call>
	reject(reason?: 'busy' | 'declined'): Promise<void>
}

export interface CallOptions {
	/** Defaults to 'mlow'. 'opus' needs an Opus encoder installed. */
	codec?: 'mlow' | 'opus'
	/** Milliseconds to wait for a relay before ending with `relay_allocate_failed`. */
	relayTimeoutMs?: number
}

export interface CallManager extends EventEmitter {
	place(jid: string, options?: CallOptions): Call
	get(callId: string): Call | undefined
	destroy(): Promise<void>
	on(event: 'incoming', listener: (call: IncomingCall) => void): this
}

export enum AudioPlayerStatus {
	Idle = 'idle',
	Buffering = 'buffering',
	Playing = 'playing',
	Paused = 'paused',
	AutoPaused = 'autopaused'
}

export enum StreamType {
	/** s16le, mono, 16 kHz. */
	Raw = 'raw',
	OggOpus = 'ogg/opus',
	/** Anything FFmpeg can read. */
	Arbitrary = 'arbitrary'
}

export interface AudioResource<T = unknown> {
	readonly metadata: T
	readonly playbackDuration: number
	readonly ended: boolean
	volume?: { setVolume(volume: number): void }
}

export interface AudioPlayer extends EventEmitter {
	readonly state: { status: AudioPlayerStatus; resource?: AudioResource }
	play(resource: AudioResource): void
	pause(): boolean
	unpause(): boolean
	stop(force?: boolean): boolean
}

export declare function createCallManager(sock: unknown): CallManager
export declare function createAudioPlayer(options?: { behaviors?: { noSubscriber?: 'pause' | 'play' | 'stop' } }): AudioPlayer
export declare function createAudioResource<T = unknown>(
	input: string | Readable,
	options?: { inputType?: StreamType; inlineVolume?: boolean; metadata?: T }
): AudioResource<T>
export declare function entersState<T extends Call | AudioPlayer>(
	target: T,
	status: CallStatus | AudioPlayerStatus,
	timeoutOrSignal: number | AbortSignal
): Promise<T>
