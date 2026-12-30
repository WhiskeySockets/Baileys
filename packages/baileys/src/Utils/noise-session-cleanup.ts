/** Internal hook for socket cleanup, outside the public handler API. */
export const CLOSE_NOISE = Symbol('closeNoise')

type NoiseHandler = {
	[CLOSE_NOISE]?: (phase: 'drain' | 'release') => Promise<void> | undefined
}

export const drainNoiseFrames = (handler: object) => (handler as NoiseHandler)[CLOSE_NOISE]?.('drain')

export const releaseNoiseSession = (handler: object | undefined) =>
	(handler as NoiseHandler | undefined)?.[CLOSE_NOISE]?.('release')
