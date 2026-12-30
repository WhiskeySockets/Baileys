import { EventEmitter } from 'node:events'
import { VIDEO_CLOCK_RATE, type VideoFrame, type VideoResource } from './video.js'

export enum VideoPlayerStatus {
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

export type VideoPlayerState =
	| { status: VideoPlayerStatus.Idle }
	| {
			status: Exclude<VideoPlayerStatus, VideoPlayerStatus.Idle>
			resource: VideoResource<unknown>
	  }

export interface CreateVideoPlayerOptions {
	behaviors?: {
		/** What to do while no call is subscribed. Defaults to `pause`. */
		noSubscriber?: 'pause' | 'play' | 'stop'
	}
}

/** @internal What a video player needs from a call: somewhere to put an access unit. */
export interface VideoFrameSink {
	/** False while the call is not connected yet; such a call does not count as a subscriber. */
	ready(): boolean
	writeVideoFrame(frame: VideoFrame): void
}

/** A stall longer than this many frames resyncs the clock instead of sending frames back to back. */
const MAX_LAG_FRAMES = 3

/**
 * Plays VideoResources into every call subscribed to it, one access unit per frame interval of the
 * resource.
 *
 * Timestamps are on one 90 kHz clock for the life of the player, so a new resource continues the
 * timeline. Frames are never dropped (a P frame cannot be skipped without breaking the picture);
 * after a stall the clock resyncs instead. A call that becomes ready, and `requestKeyframe()` (the
 * engine's `VideoKeyframeNeeded`), ask the resource for an IDR.
 *
 * Events: `stateChange(oldState, newState)`, one event per status name (`idle`, `playing`, ...)
 * with the same arguments, and `error(error)`.
 */
export class VideoPlayer extends EventEmitter {
	private current: VideoPlayerState = { status: VideoPlayerStatus.Idle }
	private readonly sinks = new Map<VideoFrameSink, boolean>()
	private readonly noSubscriber: 'pause' | 'play' | 'stop'
	private timer: NodeJS.Timeout | undefined
	/** A tick is running; a listener it notifies must not start another one inside it. */
	/** The frame read just before a Playing listener paused, delivered first on unpause. */
	private held:
		| { resource: VideoResource<unknown>; frame: NonNullable<ReturnType<VideoResource<unknown>['read']>> }
		| undefined
	private ticking = false
	private nextTick = 0
	/** Output clock in 90 kHz ticks. */
	private clock = 0

	constructor(options: CreateVideoPlayerOptions = {}) {
		super()
		this.noSubscriber = options.behaviors?.noSubscriber ?? 'pause'
	}

	get state(): VideoPlayerState {
		return this.current
	}

	/** Calls subscribed to this player that are connected and receiving video. */
	get playable(): number {
		return [...this.sinks.keys()].filter(sink => sink.ready()).length
	}

	/** Starts `resource`, replacing whatever was playing. */
	play<T>(resource: VideoResource<T>): void {
		if (resource.ended) throw new Error('Cannot play a resource that has already ended')
		if (this.current.status !== VideoPlayerStatus.Idle && this.current.resource !== resource) {
			this.current.resource.destroy()
		}

		this.setState({
			status: resource.readable ? VideoPlayerStatus.Playing : VideoPlayerStatus.Buffering,
			resource: resource as VideoResource<unknown>
		})
		this.start()
	}

	pause(): boolean {
		if (this.current.status !== VideoPlayerStatus.Playing && this.current.status !== VideoPlayerStatus.Buffering) {
			return false
		}

		this.setState({ status: VideoPlayerStatus.Paused, resource: this.current.resource })
		return true
	}

	unpause(): boolean {
		if (this.current.status !== VideoPlayerStatus.Paused && this.current.status !== VideoPlayerStatus.AutoPaused) {
			return false
		}

		const { resource } = this.current
		this.setState({ status: VideoPlayerStatus.Playing, resource })
		// A Playing listener may have stopped or replaced the resource.
		if (!this.isPlaying(resource)) return true
		// Receivers may have dropped the stream while nothing was sent.
		resource.requestKeyframe()
		this.start()
		return true
	}

	/** Stops and goes idle. Returns false when already idle. */
	stop(): boolean {
		if (this.current.status === VideoPlayerStatus.Idle) return false
		this.current.resource.destroy()
		this.setState({ status: VideoPlayerStatus.Idle })
		return true
	}

	/** Asks the playing resource for an IDR. Returns false when it cannot produce one or nothing plays. */
	requestKeyframe(): boolean {
		return this.current.status !== VideoPlayerStatus.Idle && this.current.resource.requestKeyframe()
	}

	/** @internal */
	subscribe(sink: VideoFrameSink): void {
		this.sinks.set(sink, false)
		if (this.current.status === VideoPlayerStatus.AutoPaused && sink.ready()) this.unpause()
	}

	/** @internal */
	unsubscribe(sink: VideoFrameSink): void {
		this.sinks.delete(sink)
	}

	private setState(next: VideoPlayerState): void {
		const previous = this.current
		this.current = next
		// A held frame belongs to its resource: stopping or replacing it drops the frame.
		if (this.held && (next.status === VideoPlayerStatus.Idle || next.resource !== this.held.resource)) {
			this.held = undefined
		}
		if (next.status === VideoPlayerStatus.Idle) this.halt()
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
	private isPlaying(resource: VideoResource<unknown>): boolean {
		return this.current.status === VideoPlayerStatus.Playing && this.current.resource === resource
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

		if (this.timer || this.current.status === VideoPlayerStatus.Idle) return
		const interval = 1000 / this.current.resource.fps
		const now = performance.now()
		this.nextTick += interval
		// Resync one interval out, so the frame after a stall does not follow this one at once.
		if (now - this.nextTick > MAX_LAG_FRAMES * interval) this.nextTick = now + interval
		this.timer = setTimeout(this.tick, Math.max(0, this.nextTick - now))
	}

	/** Ready sinks; asks for an IDR when one became ready since the last frame. */
	private readySinks(resource: VideoResource<unknown>): VideoFrameSink[] {
		const ready: VideoFrameSink[] = []
		let joined = false
		for (const [sink, wasReady] of this.sinks) {
			const isReady = sink.ready()
			if (isReady) ready.push(sink)
			if (isReady && !wasReady) joined = true
			this.sinks.set(sink, isReady)
		}

		if (joined) resource.requestKeyframe()
		return ready
	}

	private step(): void {
		const state = this.current
		if (state.status === VideoPlayerStatus.Idle) return
		const { resource } = state
		// The resource failed (FFmpeg missing, a bad file): report it rather than end quietly.
		if (resource.error) throw resource.error

		const ready = this.readySinks(resource)
		if (state.status === VideoPlayerStatus.AutoPaused && ready.length) {
			this.setState({ status: VideoPlayerStatus.Playing, resource })
			return
		}

		if (!ready.length && (state.status === VideoPlayerStatus.Playing || state.status === VideoPlayerStatus.Buffering)) {
			if (this.noSubscriber === 'stop') {
				this.stop()
				return
			}

			if (this.noSubscriber === 'pause') {
				this.setState({ status: VideoPlayerStatus.AutoPaused, resource })
				return
			}
		}

		if (state.status === VideoPlayerStatus.Paused || state.status === VideoPlayerStatus.AutoPaused) return

		const duration = VIDEO_CLOCK_RATE / resource.fps
		let frame = this.held?.resource === resource ? this.held.frame : undefined
		this.held = undefined
		if (!frame) {
			if (resource.ended) {
				this.setState({ status: VideoPlayerStatus.Idle })
				return
			}

			frame = resource.read()
			if (!frame) {
				// Time passes for the receiver even when the encoder is late.
				this.clock += duration
				if (state.status !== VideoPlayerStatus.Buffering)
					this.setState({ status: VideoPlayerStatus.Buffering, resource })
				return
			}
		}

		if (state.status === VideoPlayerStatus.Buffering) {
			this.setState({ status: VideoPlayerStatus.Playing, resource })
			// A Playing listener may have paused, stopped or replaced it. Paused, the frame (maybe the
			// only IDR) waits for unpause(); setState drops it on stop or replacement.
			if (!this.isPlaying(resource)) {
				if (this.current.status !== VideoPlayerStatus.Idle && this.current.resource === resource) {
					this.held = { resource, frame }
				}
				return
			}
		}

		const out: VideoFrame = { ...frame, timestamp: Math.round(this.clock), duration }
		this.clock += duration
		// A listener may also have moved a call to another player.
		for (const sink of ready) if (this.sinks.has(sink)) sink.writeVideoFrame(out)
	}
}

export function createVideoPlayer(options?: CreateVideoPlayerOptions): VideoPlayer {
	return new VideoPlayer(options)
}
