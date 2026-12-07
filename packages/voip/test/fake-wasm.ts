import { mock } from 'node:test'
import { Call } from '../src/call.js'
import type { WasmCall } from '../src/wasm.js'

/** A FIFO whose pops wait for a push, and resolve with undefined once closed. */
export class AsyncQueue<T> {
	private readonly items: T[] = []
	private readonly waiters: ((item: T | undefined) => void)[] = []
	private closed = false

	push(item: T): void {
		const waiter = this.waiters.shift()
		if (waiter) waiter(item)
		else this.items.push(item)
	}

	close(): void {
		this.closed = true
		for (const waiter of this.waiters.splice(0)) waiter(undefined)
	}

	pop(): Promise<T | undefined> {
		if (this.items.length) return Promise.resolve(this.items.shift())
		if (this.closed) return Promise.resolve(undefined)
		return new Promise(resolve => this.waiters.push(resolve))
	}
}

export type FakeEvent = { type: string; reason?: string; detail?: string }

/** A controllable stand-in for the engine's VoipCall. */
export class FakeWasmCall {
	id = 'call-1'
	peer = '1234@lid'
	currentPhase = 'calling'
	connected = false
	muted = false
	acceptPush = true
	readonly pushed: Int16Array[] = []
	readonly events = new AsyncQueue<FakeEvent>()
	readonly audio = new AsyncQueue<Int16Array>()
	terminateCalls = 0
	terminateResult = 'notified'
	private resolveEnded!: () => void
	private readonly ended = new Promise<void>(resolve => (this.resolveEnded = resolve))

	phase(): string {
		return this.currentPhase
	}

	mediaConnected(): boolean {
		return this.connected
	}

	pushPcm(frame: Int16Array): boolean {
		this.pushed.push(frame)
		return this.acceptPush
	}

	pullPcm(): Promise<Int16Array | undefined> {
		return this.audio.pop()
	}

	nextEvent(): Promise<FakeEvent | undefined> {
		return this.events.pop()
	}

	waitEnded(): Promise<void> {
		return this.ended
	}

	async setMuted(muted: boolean): Promise<void> {
		this.muted = muted
	}

	isMuted(): boolean {
		return this.muted
	}

	async terminate(): Promise<string> {
		this.terminateCalls++
		return this.terminateResult
	}

	stats(): Record<string, number> {
		return {
			rtpReceived: 10,
			audioFramesDecoded: 9,
			audioFramesDelivered: 8,
			audioFramesConcealed: 1,
			srtpUnprotectFailed: 0,
			inboundDropped: 0,
			sinkDropped: 0
		}
	}

	/** The engine reached its end: phase `ended`, both streams closed, waitEnded resolved. */
	finish(): void {
		this.currentPhase = 'ended'
		this.events.close()
		this.audio.close()
		this.resolveEnded()
	}
}

export function createCall(direction: 'outgoing' | 'incoming' = 'outgoing') {
	const wasm = new FakeWasmCall()
	const call = new Call(wasm as unknown as WasmCall, direction)
	return { wasm, call }
}

/** Lets pending promise callbacks and stream ticks run. */
export function flush(): Promise<void> {
	return new Promise(resolve => setImmediate(resolve))
}

/** A frame filled with one sample value. */
export function frameOf(value: number, samples = 960): Int16Array {
	return new Int16Array(samples).fill(value)
}

/** s16le bytes for `samples`. */
export function pcm(samples: ArrayLike<number>): Buffer {
	const out = Buffer.alloc(samples.length * 2)
	for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i]!, i * 2)
	return out
}

/**
 * Mocks setTimeout and Date, and makes performance.now() follow the mocked clock so the
 * player's drift-corrected timer and the receiver's hangover see the same time.
 */
export function useFakeClock(): { tick(ms: number): void; reset(): void } {
	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
	const now = mock.method(performance, 'now', () => Date.now())
	return {
		tick: ms => mock.timers.tick(ms),
		reset: () => {
			now.mock.restore()
			mock.timers.reset()
		}
	}
}

/** A controllable performance.now() without touching timers. */
export function useManualNow(): { set(ms: number): void; advance(ms: number): void; reset(): void } {
	let current = 0
	const now = mock.method(performance, 'now', () => current)
	return {
		set: ms => void (current = ms),
		advance: ms => void (current += ms),
		reset: () => now.mock.restore()
	}
}
