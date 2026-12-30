import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { FRAME_BYTES, FRAME_MS, frameToBuffer, isFrameLoud, SAMPLE_RATE } from './audio.js'
import { VideoReceiver, type VideoSubscribeOptions } from './video-receiver.js'

export type EndBehavior = { behavior: 'manual' } | { behavior: 'afterSilence'; durationMs: number }

/** Level above which a frame counts as speech. */
const SPEAKING_LEVEL = 0.01
/** Silence after which `speaking` emits `end`. */
const SPEAKING_HANGOVER_MS = 300
/** Unread audio a subscriber may hold (10 seconds); newer frames are dropped until it reads. */
const MAX_BUFFERED_BYTES = (10_000 / FRAME_MS) * FRAME_BYTES
/** Subscriptions made without a jid: the call's audio, whichever device `call.peer` turns into. */
const FEED = Symbol('feed')

interface AudioSubscription {
	stream: Readable
	end: EndBehavior
	silentMs: number
}

/**
 * Speaking state of the other side: `start(jid)` when audio begins, `end(jid)` after 300 ms of
 * silence.
 */
export class SpeakingMap extends EventEmitter {
	/** jid -> time of the last loud frame. */
	readonly users = new Map<string, number>()
}

/**
 * Audio and video coming out of a call. Audio is one stream: in a 1:1 call it is `call.peer`, in a
 * group call it is the engine's mix of everyone, also keyed by `call.peer` (`<call-id>@call`), so
 * `subscribe()` without a jid works for both. Video is per sender: `video(jid)`.
 */
export class CallReceiver {
	readonly speaking = new SpeakingMap()
	private readonly streams = new Map<string | typeof FEED, Set<AudioSubscription>>()
	private lastLoud = 0
	private closed = false

	constructor(
		private readonly peer: () => string,
		/** Incoming video, per sender. */
		readonly videoReceiver: VideoReceiver = new VideoReceiver()
	) {}

	/**
	 * Annex-B H.264 from `jid` (a user or device jid; `call.peer` in a 1:1 call), starting on a
	 * keyframe. Pipe it into `createVideoFileWriter` or FFmpeg. Ends with the call.
	 */
	video(jid: string = this.peer(), options?: VideoSubscribeOptions): Readable {
		return this.videoReceiver.subscribe(jid, options)
	}

	/**
	 * PCM (s16le, mono, 16 kHz) from `jid`, or without one the call's audio, which stays attached when
	 * `call.peer` changes from the user to the device that answered. The stream ends when the call
	 * ends, or after `end.durationMs` of silence with `{ behavior: 'afterSilence' }`.
	 */
	subscribe(jid?: string, options: { end?: EndBehavior } = {}): Readable {
		const stream = new Readable({ read() {} })
		if (this.closed) {
			stream.push(null)
			return stream
		}

		const key = jid ?? FEED
		const entry: AudioSubscription = { stream, end: options.end ?? { behavior: 'manual' }, silentMs: 0 }
		const set = this.streams.get(key) ?? new Set()
		set.add(entry)
		this.streams.set(key, set)
		stream.once('close', () => set.delete(entry))
		return stream
	}

	/** @internal One decoded frame from the peer. */
	frame(frame: Int16Array): void {
		// The engine can still hand over a queued frame after the call ended.
		if (this.closed) return
		const jid = this.peer()
		const now = performance.now()
		const loud = isFrameLoud(frame, SPEAKING_LEVEL)
		if (loud) {
			if (!this.speaking.users.has(jid)) {
				this.speaking.users.set(jid, now)
				this.speaking.emit('start', jid)
			}

			this.speaking.users.set(jid, now)
			this.lastLoud = now
		} else if (this.speaking.users.has(jid) && now - this.lastLoud >= SPEAKING_HANGOVER_MS) {
			this.speaking.users.delete(jid)
			this.speaking.emit('end', jid)
		}

		// The engine hands over 20 ms playout frames, not FRAME_MS ones: count what arrived.
		const feedSubs = this.streams.get(FEED)
		const jidSubs = this.streams.get(jid)
		if (!feedSubs && !jidSubs) return
		const frameMs = (frame.length * 1000) / SAMPLE_RATE
		let bytes: Buffer | undefined
		if (feedSubs) bytes = this.deliver(feedSubs, frame, frameMs, loud, bytes)
		if (jidSubs) this.deliver(jidSubs, frame, frameMs, loud, bytes)
	}

	private deliver(
		subscribers: Set<AudioSubscription>,
		frame: Int16Array,
		frameMs: number,
		loud: boolean,
		bytes: Buffer | undefined
	): Buffer | undefined {
		for (const entry of subscribers) {
			entry.silentMs = loud ? 0 : entry.silentMs + frameMs
			if (entry.end.behavior === 'afterSilence' && entry.silentMs >= entry.end.durationMs) {
				entry.stream.push(null)
				subscribers.delete(entry)
				continue
			}

			if (entry.stream.readableLength >= MAX_BUFFERED_BYTES) continue
			bytes ??= frameToBuffer(frame)
			entry.stream.push(bytes)
		}

		return bytes
	}

	/** @internal The call ended. */
	close(): void {
		this.closed = true
		for (const set of this.streams.values()) {
			for (const entry of set) entry.stream.push(null)
		}

		this.streams.clear()
		for (const jid of [...this.speaking.users.keys()]) {
			this.speaking.users.delete(jid)
			this.speaking.emit('end', jid)
		}
	}
}
