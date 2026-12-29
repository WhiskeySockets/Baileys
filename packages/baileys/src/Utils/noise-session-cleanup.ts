/** Internal hook for socket cleanup, outside the public handler API. */
export const RELEASE_NOISE_SESSION = Symbol('releaseNoiseSession')

type ReleasableNoiseHandler = {
	[RELEASE_NOISE_SESSION]?: () => Promise<void> | undefined
}

export const releaseNoiseSession = (handler: object | undefined) => {
	const noise = handler as ReleasableNoiseHandler | undefined
	return noise?.[RELEASE_NOISE_SESSION]?.()
}
