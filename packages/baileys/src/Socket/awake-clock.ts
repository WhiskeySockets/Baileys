/** The timer runs at least this often, and a pause counts as this much time */
const MAX_STEP_MS = 1_000

/** A timer that is later than this shows that the process stood still or was asleep */
const LATE_MS = 1_000

type Task = {
	/** The awake time at which `run` is due. It also runs after each pause */
	dueAt: number
	/** Returns when it is due next */
	run: (now: number, isAfterPause: boolean) => number
}

const tasks = new Set<Task>()
let timer: NodeJS.Timeout | undefined
let awakeMs = 0
let tickedAt = 0
let stepMs = 0
let ticks = 0

const getElapsed = () => {
	// the clock stands still while it has no tasks
	if (!tasks.size) return { isPause: false, countedMs: 0 }
	const elapsed = Date.now() - tickedAt
	const isPause = elapsed < 0 || elapsed > stepMs + LATE_MS
	return { isPause, countedMs: isPause ? MAX_STEP_MS : elapsed }
}

const runNextAt = (dueAt: number) => {
	clearTimeout(timer)
	stepMs = Math.min(MAX_STEP_MS, Math.max(1, dueAt - awakeMs))
	timer = setTimeout(tick, awakeMs + stepMs - awakeClock.now())
	timer.unref?.()
}

const tick = () => {
	const { isPause, countedMs } = getElapsed()
	awakeMs += countedMs
	tickedAt = Date.now()
	ticks++
	let dueAt = Infinity
	for (const task of tasks) {
		if (isPause || task.dueAt <= awakeMs) {
			try {
				task.dueAt = task.run(awakeMs, isPause)
			} catch (error) {
				task.dueAt = awakeMs + MAX_STEP_MS
				// reported as from a timer of its own, so that the other tasks still run
				setTimeout(() => {
					throw error
				})
			}
		}

		dueAt = Math.min(dueAt, task.dueAt)
	}

	if (tasks.size) runNextAt(dueAt)
}

/**
 * Time in which the process ran, in milliseconds. However long the process stands still or is asleep, that counts as a
 * second at most. So this is never ahead of the real time that has passed, and what is due by it had its time to happen.
 * All sockets of a process share its one timer.
 */
export const awakeClock = {
	now: () => awakeMs + getElapsed().countedMs,
	/** How often the timer has run. What arrives before it runs again may have been waiting to be read */
	ticks: () => ticks,
	/** Calls `run` when it is due and after each pause, until the returned function is called */
	schedule: (dueInMs: number, run: Task['run']) => {
		if (!tasks.size) {
			tickedAt = Date.now()
			stepMs = 0
		}

		const task = { dueAt: awakeClock.now() + dueInMs, run }
		tasks.add(task)
		// the timer is only set again for one that is due before it
		if (tasks.size === 1 || task.dueAt < awakeMs + stepMs) runNextAt(task.dueAt)
		return () => {
			tasks.delete(task)
			if (!tasks.size) clearTimeout(timer)
		}
	}
}
