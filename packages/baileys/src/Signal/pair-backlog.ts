import { Boom } from '@hapi/boom'
import { DisconnectReason, type LIDMapping } from '../Types'
import { makeTurns, quietTurn } from '../Utils/turns'
import { jidDecode } from '../WABinary'

/** At most this many pairs are saved in one pass of the event loop. */
const PAIRS_PER_SAVE = 128
/** For the parts of a longer list that somebody waits for. */
const turns = makeTurns(10)

/** `users` holds a phone number, its LID, the next phone number and so on. Thousands of accounts can wait with thousands of pairs. */
type Part = { users: Float64Array; since: number; saves: Promise<void>[]; end: (saved: Promise<unknown>) => void }

/** Stands for a user whose pair was saved before the rest of its part. */
const SAVED = -1

const numberOf = (jid: string) => Number(jidDecode(jid)?.user ?? NaN)

/** The pairs as numbers, or `undefined` if one has a device or anything else that is lost in a number. */
const toUsers = (pairs: LIDMapping[]) => {
	const users = new Float64Array(2 * pairs.length)
	let at = 0
	for (const { pn, lid } of pairs) {
		const [pnUser, lidUser] = [numberOf(pn), numberOf(lid)]
		if (pn !== `${pnUser}@s.whatsapp.net` || lid !== `${lidUser}@lid`) return
		users[at++] = pnUser
		users[at++] = lidUser
	}

	return users
}

const toPairs = (users: number[]) =>
	Array.from({ length: users.length / 2 }, (_, i) => ({
		pn: `${users[2 * i]}@s.whatsapp.net`,
		lid: `${users[2 * i + 1]}@lid`
	}))

/**
 * Pairs that an account has received but not saved yet, oldest first. All accounts in the process take turns to save
 * theirs, after more urgent work. Whoever asks for one of these pairs has it saved at once, so a pair is never used
 * before that.
 */
export class PairBacklog {
	private parts: Part[] = []
	private isTakingTurns = false
	/** What is being saved, one after the other, so the last pair of a user wins. */
	private readonly saving = new Set<number[]>()
	private lastSave: Promise<unknown> = Promise.resolve()
	private isClosed = false

	/** @param save - saves pairs. It must not wait for `settle`, which waits for it. */
	constructor(private readonly save: (pairs: LIDMapping[]) => Promise<void>) {}

	get isEmpty() {
		return !this.parts.length && !this.saving.size
	}

	/** Saves the pairs now, and before them what waits for the same users. */
	async saveNow(pairs: LIDMapping[]) {
		const older = this.settle(pairs.flatMap(({ pn, lid }) => [pn, lid]))
		const users = older || pairs.length > PAIRS_PER_SAVE ? toUsers(pairs) : undefined
		// comes after the older ones, and is found from now on
		if (users) return this.saveUsers([...users])
		await older
		await this.save(pairs)
	}

	/** Saves the pairs in turn. Returns when they are saved, and throws if they can't be or if the socket ends before. */
	add(pairs: LIDMapping[]): Promise<void> {
		const users = toUsers(pairs)
		if (!users) return this.saveNow(pairs)

		// `pairs` can be freed from here on
		const saved: Promise<unknown>[] = []
		const since = performance.now()
		for (let at = 0; at < users.length; at += 2 * PAIRS_PER_SAVE) {
			const part = users.subarray(at, at + 2 * PAIRS_PER_SAVE)
			saved.push(new Promise(end => this.parts.push({ users: part, since, saves: [], end })))
		}

		if (this.isClosed) this.close()
		else if (!this.isTakingTurns) void this.takeTurns()
		return Promise.all(saved).then(() => {})
	}

	/** Waits until the pairs of these users are saved. The rest keeps waiting for its turn. */
	settle(jids: string[]): Promise<unknown> | undefined {
		if (this.isEmpty) return
		const wanted = new Set(jids.map(numberOf))
		// what shares a user with a wanted pair is saved with it, so the last pair of a user wins
		for (let size = 0; size < wanted.size; ) {
			size = wanted.size
			this.forEachPair((pn, lid) => {
				if (wanted.has(pn) || wanted.has(lid)) wanted.add(pn).add(lid)
			})
		}

		const users: number[] = []
		const from = new Set<Part>()
		this.forEachPair((pn, lid, part, at) => {
			if (!wanted.has(pn)) return
			users.push(pn, lid)
			from.add(part)
			part.users.fill(SAVED, at, at + 2)
		})
		if (users.length) {
			const saved = this.saveUsers(users)
			for (const part of from) part.saves.push(saved)
			this.end(part => part.users.every(user => user === SAVED))
		}

		if ([...this.saving].some(some => some.some(user => wanted.has(user)))) return this.lastSave
	}

	/** Forgets what waits for a turn. */
	close() {
		this.isClosed = true
		const error = new Boom('Socket ended before the pairs were saved', {
			statusCode: DisconnectReason.connectionClosed
		})
		for (const { end } of this.parts.splice(0)) end(Promise.reject(error))
	}

	/** What has nothing left to wait for a turn ends with its saves. */
	private end(isDone: (part: Part) => boolean) {
		const done = this.parts.filter(isDone)
		this.parts = this.parts.filter(part => !done.includes(part))
		for (const { saves, end } of done) end(Promise.all(saves))
	}

	private forEachPair(visit: (pn: number, lid: number, part: Part, at: number) => void) {
		for (const part of this.parts) {
			const { users } = part
			for (let at = 0; at < users.length; at += 2) {
				if (users[at] !== SAVED) visit(users[at]!, users[at + 1]!, part, at)
			}
		}
	}

	private async takeTurns() {
		this.isTakingTurns = true
		while (this.parts.length) {
			await quietTurn(this.parts[0]!.since)
			// small lists share a save
			let count = 0
			const end = this.parts.findIndex(({ users }) => (count += users.length) > 2 * PAIRS_PER_SAVE)
			const parts = this.parts.slice(0, end < 0 ? undefined : end)
			const saved = this.saveUsers(parts.flatMap(({ users }) => [...users]).filter(user => user !== SAVED))
			for (const { saves } of parts) saves.push(saved)
			this.end(part => parts.includes(part))
			await this.lastSave
		}

		this.isTakingTurns = false
	}

	private saveUsers(users: number[]) {
		this.saving.add(users)
		const saved = this.lastSave.then(async () => {
			for (let at = 0; at < users.length; at += 2 * PAIRS_PER_SAVE) {
				if (users.length > 2 * PAIRS_PER_SAVE) await turns()
				await this.save(toPairs(users.slice(at, at + 2 * PAIRS_PER_SAVE)))
			}
		})
		// whoever added the pairs gets the error
		this.lastSave = saved.catch(() => {}).then(() => this.saving.delete(users))
		return saved
	}
}
