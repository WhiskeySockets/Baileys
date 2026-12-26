import { Boom } from '@hapi/boom'
import { AsyncLocalStorage } from 'async_hooks'
import { DisconnectReason, type LIDMapping } from '../Types'
import { takeTurn } from '../Utils/turns'
import { isHostedLidUser, isLidUser, jidDecode } from '../WABinary'

/** At most this many pairs are saved at once. */
const PAIRS_PER_SAVE = 1_024

type Pairs = {
	pairs: LIDMapping[]
	/** Who the pairs are about, once somebody has asked. Without it, each lookup would go through all pairs. */
	users?: Set<string>
}

type List = Pairs & {
	since: number
	/** of pairs that somebody has asked for */
	saves: Promise<void>[]
	end: (saved: Promise<unknown>) => void
}

const isPlain = (jid: string) => /^\d+@(?:s\.whatsapp\.net|lid)$/.test(jid)
const toPlain = (jid: string) =>
	isPlain(jid) ? jid : `${jidDecode(jid)?.user}@${isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : 's.whatsapp.net'}`

const usersOf = (pairs: LIDMapping[]) => new Set(pairs.flatMap(({ pn, lid }) => [toPlain(pn), toPlain(lid)]))
const usersIn = (list: Pairs) => (list.users ??= usersOf(list.pairs))
const haveCommon = (a: Set<string>, b: Set<string>) => {
	const [small, large] = a.size < b.size ? [a, b] : [b, a]
	for (const user of small) if (large.has(user)) return true
	return false
}

const closedError = () =>
	new Boom('Socket ended before the pairs were saved', { statusCode: DisconnectReason.connectionClosed })

/** What runs for a save, like the move of a session, must not wait for that save. */
const inSave = new AsyncLocalStorage<{ backlog: PairBacklog; isDone: boolean }>()

/**
 * Lists of pairs that an account has received but not saved yet, oldest first. All accounts in the process take turns to
 * save theirs, after more urgent work. Whoever asks for a pair has it saved at once, so none is ever used before that.
 */
export class PairBacklog {
	private waiting: List[] = []
	private isTakingTurns = false
	/** What is being saved, with its end. The saves run one after the other, so the last pair of a user wins. */
	private readonly saving = new Map<Pairs, Promise<void>>()
	private lastSave: Promise<void> = Promise.resolve()
	private isClosed = false

	constructor(private readonly save: (pairs: LIDMapping[]) => Promise<void>) {}

	get isEmpty() {
		return !this.waiting.length && !this.saving.size
	}

	private get isInSave() {
		const save = inSave.getStore()
		return save?.backlog === this && !save.isDone
	}

	/**
	 * Leaves out what is saved already, so that nobody waits for it. Such a pair stays if something else about the same
	 * people still has to be saved, as the last one wins.
	 */
	withoutSaved(pairs: LIDMapping[], isSaved: (pair: LIDMapping) => boolean) {
		const others = pairs.filter(pair => !isSaved(pair))
		if (others.length === pairs.length) return pairs
		const open = [usersOf(others), ...[...this.waiting, ...this.saving.keys()].map(usersIn)]
		return pairs.filter(({ pn, lid }) => open.some(users => users.has(toPlain(pn)) || users.has(toPlain(lid))))
	}

	/** Saves the pairs now, and before them what waits for the same users. */
	saveNow(pairs: LIDMapping[]): Promise<void> {
		void this.settle(pairs.flatMap(({ pn, lid }) => [pn, lid]))
		return this.saveAll(pairs)
	}

	/** Saves the pairs in turn. Returns when they are saved, and throws if they can't be or if the socket ends before. */
	add(pairs: LIDMapping[]): Promise<void> {
		if (this.isClosed) return Promise.reject(closedError())
		// `settle` would not find a device
		if (!pairs.every(({ pn, lid }) => isPlain(pn) && isPlain(lid))) return this.saveNow(pairs)

		const saved: Promise<unknown>[] = []
		const since = performance.now()
		for (let at = 0; at < pairs.length; at += PAIRS_PER_SAVE) {
			const part = pairs.slice(at, at + PAIRS_PER_SAVE)
			saved.push(new Promise(end => this.waiting.push({ pairs: part, since, saves: [], end })))
		}

		if (!this.isTakingTurns) void this.takeTurns()
		return Promise.all(saved).then(() => {})
	}

	/**
	 * For pairs that are saved without waiting, in a transaction: what is older and about the same users saves them once
	 * more after its own, so the last pair of a user wins here too.
	 */
	saveAgain(pairs: LIDMapping[]) {
		if (this.isInSave) return
		const newer = pairs.map(({ pn, lid }) => ({ pn: toPlain(pn), lid: toPlain(lid) }))
		const users = usersOf(newer)
		for (const older of [...this.waiting, ...this.saving.keys()]) {
			if (!haveCommon(usersIn(older), users)) continue
			older.pairs = [...older.pairs, ...newer]
			older.users = undefined
		}
	}

	/** Waits until the pairs of these users are saved. */
	settle(jids: string[]): Promise<void> | undefined {
		if (this.isEmpty || this.isInSave) return
		const wanted = new Set(jids.map(toPlain))
		const isWanted = ({ pn, lid }: LIDMapping) => wanted.has(pn) || wanted.has(lid)
		const hasWanted = (list: List) => haveCommon(usersIn(list), wanted)
		// what shares a user with a wanted pair is saved with it, so the last pair of a user wins
		for (let size = 0; size < wanted.size; ) {
			size = wanted.size
			for (const list of this.waiting) {
				if (!hasWanted(list)) continue
				for (const pair of list.pairs) if (isWanted(pair)) wanted.add(pair.pn).add(pair.lid)
			}
		}

		const lists = this.waiting.filter(hasWanted)
		if (lists.length) {
			const saved = this.saveAll(lists.flatMap(({ pairs }) => pairs.filter(isWanted)))
			for (const list of lists) {
				list.pairs = list.pairs.filter(pair => !isWanted(pair))
				list.users = undefined
				list.saves.push(saved)
				if (!list.pairs.length) list.end(Promise.all(list.saves))
			}

			this.waiting = this.waiting.filter(({ pairs }) => pairs.length)
		}

		let last: Promise<void> | undefined
		for (const [list, end] of this.saving) if (haveCommon(usersIn(list), wanted)) last = end
		return last
	}

	/** Forgets what waits for a turn. */
	close() {
		this.isClosed = true
		for (const { end } of this.waiting.splice(0)) end(Promise.reject(closedError()))
	}

	private async takeTurns() {
		this.isTakingTurns = true
		while (this.waiting.length) {
			await takeTurn(this.waiting[0]!.since)
			// as many lists as fit in one save, or one that `saveAgain` has made longer than that
			let size = 0
			const end = this.waiting.findIndex(({ pairs }) => (size += pairs.length) > PAIRS_PER_SAVE)
			const lists = this.waiting.splice(0, end < 0 ? this.waiting.length : Math.max(end, 1))
			const saved = this.saveAll(lists.flatMap(({ pairs }) => pairs))
			for (const { saves, end } of lists) end(Promise.all([...saves, saved]))
			await this.lastSave
		}

		this.isTakingTurns = false
	}

	private saveAll(pairs: LIDMapping[]) {
		const list: Pairs = { pairs }
		const save = { backlog: this as PairBacklog, isDone: false }
		const saved = this.lastSave
			.then(async () => {
				const errors: unknown[] = []
				// `saveAgain` can add pairs meanwhile
				for (let at = 0; at < list.pairs.length; ) {
					if (at) await takeTurn()
					const part = list.pairs.slice(at, at + PAIRS_PER_SAVE)
					at += part.length
					// one session that can't be moved doesn't keep the other parts from being saved
					await inSave.run(save, () => this.save(part)).catch((err: unknown) => errors.push(err))
				}

				if (errors.length) throw errors[0]
			})
			.finally(() => (save.isDone = true))
		// whoever added the pairs gets the error
		this.lastSave = saved.catch(() => {}).then(() => void this.saving.delete(list))
		this.saving.set(list, this.lastSave)
		return saved
	}
}
