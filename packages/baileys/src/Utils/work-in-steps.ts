import { nextTurn } from './map-yielding'

/** Work that is shorter than this has no breaks */
const MIN_STEP_MS = 5

/** How long the end of a connection waits for work that has begun, e.g. if the key store doesn't answer */
const MAX_FINISH_WAIT_MS = 2_000

/**
 * Lets the event loop go on between the steps of long work, such as a part of the chat history. Once the connection
 * ends, work that has begun is finished without a break before the app hears of it, as the app may close its key store then.
 */
export class WorkInSteps {
	private open = 0
	private isEnding = false
	private stepStartedAt = 0
	private onAllDone: (() => void) | undefined

	/**
	 * Call this before the first break
	 *
	 * @param startedAt - when the work began, if that was earlier
	 * @returns a function to call when the work is done
	 */
	begin(startedAt = performance.now()) {
		let isDone = false
		if (!this.open++) this.stepStartedAt = startedAt
		return () => {
			if (isDone) return
			isDone = true
			if (!--this.open) this.onAllDone?.()
		}
	}

	/** Waits until timers, socket reads and other connections had their turn, unless the last one was just now or the connection ends */
	async nextStep() {
		if (this.isEnding || performance.now() - this.stepStartedAt < MIN_STEP_MS) return
		await nextTurn()
		this.stepStartedAt = performance.now()
	}

	/**
	 * Finishes the work without more breaks, then does `last`. Later work has no breaks either, until `resume`
	 *
	 * @returns false if it took too long. The work goes on, but nobody waits for it anymore
	 */
	async finish(last: () => Promise<void>) {
		this.isEnding = true
		let timer: ReturnType<typeof setTimeout> | undefined
		const work = async () => {
			if (this.open) await new Promise<void>(resolve => (this.onAllDone = resolve))
			await last()
			return true
		}

		try {
			return await Promise.race([
				work(),
				new Promise<false>(resolve => (timer = setTimeout(() => resolve(false), MAX_FINISH_WAIT_MS)))
			])
		} finally {
			clearTimeout(timer)
			this.onAllDone = undefined
		}
	}

	/** A new connection starts, so there are breaks again */
	resume() {
		this.isEnding = false
	}
}
