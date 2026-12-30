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
	/** False while the call is not connected yet; such a call does not count as a subscriber. */
	ready(): boolean
	writeFrame(frame: Int16Array): void
}

/** Ticks this far behind are dropped instead of played back to back. */
const MAX_LAG_FRAMES = 3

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
	/** A tick is running; a listener it notifies must not start another one inside it. */
	/** The frame read just before a Playing listener paused, delivered first on unpause. */
	private held: { resource: AudioResource<unknown>; frame: Int16Array } | undefined
	private ticking = false
	private nextTick = 0

	constructor(options: CreateAudioPlayerOptions = {}) {
		super()
		this.noSubscriber = options.behaviors?.noSubscriber ?? 'pause'
	}

	get state(): AudioPlayerState {
		return this.current
	}

	/** Calls subscribed to this player that are connected and receiving audio. */
	get playable(): number {
		let count = 0
		for (const sink of this.sinks) if (sink.ready()) count++
		return count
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
		if (this.current.status === AudioPlayerStatus.AutoPaused && sink.ready()) this.unpause()
	}

	/** @internal */
	unsubscribe(sink: FrameSink): void {
		this.sinks.delete(sink)
	}

	private setState(next: AudioPlayerState): void {
		const previous = this.current
		this.current = next
		// A held frame belongs to its resource: stopping or replacing it drops the frame.
		if (this.held && (next.status === AudioPlayerStatus.Idle || next.resource !== this.held.resource)) {
			this.held = undefined
		}
		if (next.status === AudioPlayerStatus.Idle) this.halt()
		if (
			previous.status !== next.status ||
			('resource' in previous && 'resource' in next && previous.resource !== next.resource)
		) {
			this.emit('stateChange', previous, next)
			// A stateChange listener may have moved on to another state already.
			if (this.current === next) this.emit(next.status, previous, next)
		}
	}

	/** Whether `resource` still plays, after listeners notified of a transition had their say. */
	private isPlaying(resource: AudioResource<unknown>): boolean {
		return this.current.status === AudioPlayerStatus.Playing && this.current.resource === resource
	}

	private start(): void {
		if (this.timer || this.ticking) return
		this.nextTick = performance.now()
		this.tick()
	}

	private halt(): void {
		clearTimeout(this.timer)
		this.timer = undefined
	}

	private tick = (): void => {
		this.timer = undefined
		this.ticking = true
		try {
			this.step()
		} catch (error) {
			this.stop()
			if (this.listenerCount('error')) this.emit('error', error)
		} finally {
			this.ticking = false
		}

		// A listener may have called play() and started a new clock.
		if (this.timer || this.current.status === AudioPlayerStatus.Idle) return
		// Drift-corrected 60 ms clock that resyncs after a stall instead of bursting.
		const now = performance.now()
		this.nextTick += FRAME_MS
		// Resync one frame out, so the frame after a stall does not follow this one at once.
		if (now - this.nextTick > MAX_LAG_FRAMES * FRAME_MS) this.nextTick = now + FRAME_MS
		this.timer = setTimeout(this.tick, Math.max(0, this.nextTick - now))
	}

	private step(): void {
		const state = this.current
		if (state.status === AudioPlayerStatus.Idle) return
		const { resource } = state

		let singleReady: FrameSink | undefined
		let multiReady: FrameSink[] | undefined
		let readyCount = 0
		for (const sink of this.sinks) {
			if (!sink.ready()) continue
			readyCount++
			if (readyCount === 1) {
				singleReady = sink
			} else {
				multiReady ??= [singleReady!]
				multiReady.push(sink)
			}
		}

		if (state.status === AudioPlayerStatus.AutoPaused && readyCount) {
			this.setState({ status: AudioPlayerStatus.Playing, resource })
			return
		}

		if (!readyCount && (state.status === AudioPlayerStatus.Playing || state.status === AudioPlayerStatus.Buffering)) {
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

		let frame = this.held?.resource === resource ? this.held.frame : undefined
		this.held = undefined
		if (!frame) {
			if (resource.ended) {
				this.setState({ status: AudioPlayerStatus.Idle })
				return
			}

			frame = resource.read()
			if (!frame) {
				if (state.status !== AudioPlayerStatus.Buffering)
					this.setState({ status: AudioPlayerStatus.Buffering, resource })
				return
			}
		}

		if (state.status === AudioPlayerStatus.Buffering) {
			this.setState({ status: AudioPlayerStatus.Playing, resource })
			// A Playing listener may have paused, stopped or replaced it. Paused, the frame waits for
			// unpause(); setState drops it on stop or replacement.
			if (!this.isPlaying(resource)) {
				if (this.current.status !== AudioPlayerStatus.Idle && this.current.resource === resource) {
					this.held = { resource, frame }
				}
				return
			}
		}

		// A listener may also have moved a call to another player.
		if (multiReady) {
			for (const sink of multiReady) if (this.sinks.has(sink)) sink.writeFrame(frame)
		} else if (singleReady && this.sinks.has(singleReady)) {
			singleReady.writeFrame(frame)
		}
	}
}

export function createAudioPlayer(options?: CreateAudioPlayerOptions): AudioPlayer {
	return new AudioPlayer(options)
}
