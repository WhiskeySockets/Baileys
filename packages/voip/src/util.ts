import { once } from 'node:events'
import type { Call, CallStatus } from './call.js'
import type { AudioPlayer, AudioPlayerStatus } from './player.js'
import type { VideoPlayer, VideoPlayerStatus } from './video-player.js'

/**
 * Resolves with `target` once it is in `status`, or rejects after `timeoutOrSignal` (milliseconds
 * or an AbortSignal). Same contract as discord.js' entersState.
 */
export async function entersState<T extends Call>(
	target: T,
	status: CallStatus,
	timeoutOrSignal: number | AbortSignal
): Promise<T>
export async function entersState<T extends AudioPlayer>(
	target: T,
	status: AudioPlayerStatus,
	timeoutOrSignal: number | AbortSignal
): Promise<T>
export async function entersState<T extends VideoPlayer>(
	target: T,
	status: VideoPlayerStatus,
	timeoutOrSignal: number | AbortSignal
): Promise<T>
export async function entersState<T extends Call | AudioPlayer | VideoPlayer>(
	target: T,
	status: string,
	timeoutOrSignal: number | AbortSignal
): Promise<T> {
	if (target.state.status === status) return target
	if (typeof timeoutOrSignal !== 'number') {
		await once(target, status, { signal: timeoutOrSignal })
		return target
	}

	// A referenced timer, unlike AbortSignal.timeout(), keeps Node alive until the wait settles.
	const controller = new AbortController()
	const timer = setTimeout(
		() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
		timeoutOrSignal
	)
	try {
		await once(target, status, { signal: controller.signal })
	} finally {
		clearTimeout(timer)
	}

	return target
}
