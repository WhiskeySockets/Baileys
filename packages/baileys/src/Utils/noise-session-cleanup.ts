const noiseSessionCleanups = new WeakMap<object, () => void>()

export const registerNoiseSessionCleanup = (handler: object, release: () => void) => {
	noiseSessionCleanups.set(handler, release)
}

export const releaseNoiseSession = (handler: object | undefined) => {
	if (!handler) {
		return
	}

	const release = noiseSessionCleanups.get(handler)
	if (release) {
		noiseSessionCleanups.delete(handler)
		release()
	}
}
