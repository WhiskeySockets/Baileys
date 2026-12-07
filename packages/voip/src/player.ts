import { EventEmitter } from 'node:events'
import { FRAME_MS } from './audio.js'
import type { AudioResource } from './resource.js'

export enum AudioPlayerStatus {
	/** Nothing to play. */
	Idle = 'idle',
	/** Waiting for the resource's first frames. */
	Buffering = 'buffering',
	Playing = 'playing',
	/** Paused by `pause()`. */
	Paused = 'paused',
	/** Paused because no call is subscribed (see `behaviors.noSubscriber`). */
	AutoPaused = 'autopaused'
}

export type AudioPlayerState =
	| { status: AudioPlayerStatus.Idle }
	| {
			status: Exclude<AudioPlayerStatus, AudioPlayerStatus.Idle>
			resource: AudioResource<unknown>
	  }

export interface CreateAudioPlayerOptions {
	behaviors?: {
		/** What to do while no call is subscribed. Defaults to `pause`. */
		noSubscriber?: 'pause' | 'play' | 'stop'
	}
}

/** @internal What a player needs from a call: somewhere to put a frame. */
export interface FrameSink {
	writeFrame(frame: Int16Array): void
}

/**
 * Plays AudioResources into every call subscribed to it, one 60 ms frame at a time.
 *
 * Events: `stateChange(oldState, newState)`, one event per status name (`idle`, `playing`, ...)
 * with the same arguments, and `error(error)`.
 */
export class AudioPlayer extends EventEmitter {
	private current: AudioPlayerState = { status: AudioPlayerStatus.Idle }
	private readonly sinks = new Set<FrameSink>()
	private readonly noSubscriber: 'pause' | 'play' | 'stop'
	private timer: NodeJS.Timeout | undefined
	private nextTick = 0

	constructor(options: CreateAudioPlayerOptions = {}) {
		super()
		this.noSubscriber = options.behaviors?.noSubscriber ?? 'pause'
	}

	get state(): AudioPlayerState {
		return this.current
	}

	/** Every call currently fed by this player. */
	get playable(): number {
		return this.sinks.size
	}

	/** Starts `resource`, replacing whatever was playing. */
	play<T>(resource: AudioResource<T>): void {
		if (resource.ended) throw new Error('Cannot play a resource that has already ended')
		if (this.current.status !== AudioPlayerStatus.Idle && this.current.resource !== resource) {
			this.current.resource.destroy()
		}

		this.setState({
			status: resource.readable ? AudioPlayerStatus.Playing : AudioPlayerStatus.Buffering,
			resource: resource as AudioResource<unknown>
		})
		this.start()
	}

	pause(): boolean {
		if (this.current.status !== AudioPlayerStatus.Playing && this.current.status !== AudioPlayerStatus.Buffering) {
			return false
		}

		this.setState({ status: AudioPlayerStatus.Paused, resource: this.current.resource })
		return true
	}

	unpause(): boolean {
		if (this.current.status !== AudioPlayerStatus.Paused && this.current.status !== AudioPlayerStatus.AutoPaused) {
			return false
		}

		this.setState({ status: AudioPlayerStatus.Playing, resource: this.current.resource })
		this.start()
		return true
	}

	/** Stops and goes idle. Returns false when already idle. */
	stop(): boolean {
		if (this.current.status === AudioPlayerStatus.Idle) return false
		this.current.resource.destroy()
		this.setState({ status: AudioPlayerStatus.Idle })
		return true
	}

	/** @internal */
	subscribe(sink: FrameSink): void {
		this.sinks.add(sink)
		if (this.current.status === AudioPlayerStatus.AutoPaused) this.unpause()
	}

	/** @internal */
	unsubscribe(sink: FrameSink): void {
		this.sinks.delete(sink)
	}

	private setState(next: AudioPlayerState): void {
		const previous = this.current
		this.current = next
		if (next.status === AudioPlayerStatus.Idle) this.halt()
		if (previous.status !== next.status || ('resource' in previous && 'resource' in next && previous.resource !== next.resource)) {
			this.emit('stateChange', previous, next)
			this.emit(next.status, previous, next)
		}
	}

	private start(): void {
		if (this.timer) return
		this.nextTick = performance.now()
		this.tick()
	}

	private halt(): void {
		clearTimeout(this.timer)
		this.timer = undefined
	}

	private tick = (): void => {
		this.timer = undefined
		try {
			this.step()
		} catch (error) {
			this.emit('error', error)
			this.stop()
		}

		if (this.current.status === AudioPlayerStatus.Idle) return
		// Drift-corrected 60 ms clock.
		this.nextTick += FRAME_MS
		this.timer = setTimeout(this.tick, Math.max(0, this.nextTick - performance.now()))
	}

	private step(): void {
		const state = this.current
		if (state.status === AudioPlayerStatus.Idle) return
		const { resource } = state

		if (!this.sinks.size && (state.status === AudioPlayerStatus.Playing || state.status === AudioPlayerStatus.Buffering)) {
			if (this.noSubscriber === 'stop') {
				this.stop()
				return
			}

			if (this.noSubscriber === 'pause') {
				this.setState({ status: AudioPlayerStatus.AutoPaused, resource })
				return
			}
		}

		if (state.status === AudioPlayerStatus.Paused || state.status === AudioPlayerStatus.AutoPaused) return

		if (resource.ended) {
			this.setState({ status: AudioPlayerStatus.Idle })
			return
		}

		const frame = resource.read()
		if (!frame) {
			if (state.status !== AudioPlayerStatus.Buffering) this.setState({ status: AudioPlayerStatus.Buffering, resource })
			return
		}

		if (state.status === AudioPlayerStatus.Buffering) this.setState({ status: AudioPlayerStatus.Playing, resource })
		for (const sink of this.sinks) sink.writeFrame(frame)
	}
}

export function createAudioPlayer(options?: CreateAudioPlayerOptions): AudioPlayer {
	return new AudioPlayer(options)
}
