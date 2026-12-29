/** Internal symbol implemented by `NoiseHandler` to release its WASM session without a per-connection WeakMap entry. */
export const RELEASE_NOISE_SESSION = Symbol('releaseNoiseSession')

type ReleasableNoiseHandler = {
	[RELEASE_NOISE_SESSION]?: () => void
}

export const releaseNoiseSession = (handler: object | undefined) => {
	;(handler as ReleasableNoiseHandler | undefined)?.[RELEASE_NOISE_SESSION]?.()
}
