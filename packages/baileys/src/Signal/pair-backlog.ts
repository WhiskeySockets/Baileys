import { Boom } from '@hapi/boom'
import { AsyncLocalStorage } from 'async_hooks'
import { DisconnectReason, type LIDMapping } from '../Types'
import { runOutsideContext } from '../Utils/async-context'
import { takeTurn } from '../Utils/turns'
import { isHostedLidUser, isLidUser, jidDecode } from '../WABinary'

/** At most this many pairs are saved at once. */
const PAIRS_PER_SAVE = 1_024

type List = {
	pairs: LIDMapping[]
	/** Who the pairs are about, once somebody has asked. Without it, each lookup would go through all pairs. */
	users?: Set<string>
	since: number
	/** of pairs that somebody has asked for */
	saves: Promise<void>[]
	end: (saved: Promise<unknown>) => void
}

/** What is saved again after a transaction: pairs, oldest first, with the list each came in, and who they are about. */
type Noted = { pairs: Map<string, { pair: LIDMapping; list: object }>; users: Set<string> }

const isPlain = (jid: string) => /^\d+@(?:s\.whatsapp\.net|lid)$/.test(jid)
const toPlain = (jid: string) =>
	isPlain(jid) ? jid : `${jidDecode(jid)?.user}@${isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : 's.whatsapp.net'}`

const usersOf = (pairs: LIDMapping[]) => new Set(pairs.flatMap(({ pn, lid }) => [toPlain(pn), toPlain(lid)]))
const usersIn = (list: List) => (list.users ??= usersOf(list.pairs))
const haveCommon = (a: Set<string>, b: Set<string>) => {
	const [small, large] = a.size < b.size ? [a, b] : [b, a]
	for (const user of small) if (large.has(user)) return true
	return false
}

const closedError = () =>
	new Boom('Socket ended before the pairs were saved', { statusCode: DisconnectReason.connectionClosed })

/** the pairs that have someone in common with one of the lists */
const pairsAbout = (lists: Set<string>[], pairs: LIDMapping[]) =>
	pairs.filter(({ pn, lid }) => lists.some(users => users.has(toPlain(pn)) || users.has(toPlain(lid))))

/** Adds what is about the same people. A pair that comes in often is kept once, as the last one. */
const note = ({ pairs, users }: Noted, newer: LIDMapping[]) => {
	const list = {}
	for (const pair of newer) {
		const pn = toPlain(pair.pn)
		const lid = toPlain(pair.lid)
		if (!users.has(pn) && !users.has(lid)) continue
		const key = `${pair.pn} ${pair.lid}`
		pairs.delete(key)
		pairs.set(key, { pair, list })
		users.add(pn).add(lid)
	}
}

const toLists = ({ pairs }: Noted) => {
	const lists = new Map<object, LIDMapping[]>()
	for (const { pair, list } of pairs.values()) {
		if (lists.has(list)) lists.get(list)!.push(pair)
		else lists.set(list, [pair])
	}

	return lists.values()
}

/** What runs for a save, like the move of a session, must not wait for that save. */
const inSave = new AsyncLocalStorage<{ backlog: PairBacklog; isDone: boolean }>()

/**
 * Lists of pairs that an account has received but not saved yet, oldest first. All accounts in the process take turns to
 * save theirs, after more urgent work. Whoever asks for a pair has it saved at once, so none is ever used before that.
 */
export class PairBacklog {
	private waiting: List[] = []
	private isTakingTurns = false
	/** Who each save is about, and its end. The saves run one after the other, so the last pair of a user wins. */
	private readonly saving = new Map<Set<string>, Promise<void>>()
	private lastSave: Promise<void> = Promise.resolve()
	/** one for each time that a transaction which still runs has replaced such pairs */
	private readonly toSaveAgain = new Set<Noted>()
	private isClosed = false

	constructor(private readonly save: (pairs: LIDMapping[]) => Promise<void>) {}

	get isEmpty() {
		return !this.waiting.length && !this.saving.size
	}

	private get isInSave() {
		const save = inSave.getStore()
		return save?.backlog === this && !save.isDone
	}

	/** who still has a pair to save */
	private get open() {
		return [...this.waiting.map(usersIn), ...this.saving.keys(), ...[...this.toSaveAgain].map(({ users }) => users)]
	}

	/**
	 * Leaves out what is saved already, so that nobody waits for it. Such a pair stays if something else about the same
	 * people still has to be saved, as the last one wins.
	 */
	withoutSaved(pairs: LIDMapping[], isSaved: (pair: LIDMapping) => boolean) {
		const others = pairs.filter(pair => !isSaved(pair))
		if (others.length === pairs.length) return pairs
		return pairsAbout([usersOf(others), ...this.open], pairs)
	}

	/** Saves the pairs now, and before them what waits for the same users. */
	saveNow(pairs: LIDMapping[], save = this.save): Promise<void> {
		void this.settle(pairs.flatMap(({ pn, lid }) => [pn, lid]))
		return this.saveAll(pairs, save)
	}

	/**
	 * For pairs that a transaction saves without waiting, as it can hold a lock that saving needs. If something older about
	 * the same people still has to be saved, the result saves them once more after it, so the last pair of a user wins.
	 * It has to be called at the end of the transaction, also if that is undone.
	 */
	saveAgain(pairs: LIDMapping[], onError: (err: unknown) => void): ((isCommitted: boolean) => void) | undefined {
		if (this.isInSave) return
		const newer = pairsAbout(this.open, pairs)
		if (!newer.length) return
		const noted: Noted = { pairs: new Map(), users: usersOf(newer) }
		note(noted, newer)
		this.toSaveAgain.add(noted)
		return isCommitted => {
			const all = [...this.toSaveAgain]
			this.toSaveAgain.delete(noted)
			if (!isCommitted) return
			for (const list of toLists(noted)) {
				// also newer than what other transactions have stored before this one and save again later
				for (const other of all.slice(0, all.indexOf(noted))) note(other, list)
				void runOutsideContext(() => this.saveNow(list)).catch(onError)
			}
		}
	}

	/** Pairs that come in while a transaction runs are newer than its own, although it is written after them. */
	addNewer(pairs: LIDMapping[]) {
		if (this.isInSave) return
		for (const noted of this.toSaveAgain) note(noted, pairs)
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
		for (const [users, end] of this.saving) if (haveCommon(users, wanted)) last = end
		return last
	}

	/** Runs a save of a transaction. It must not wait for the others, nor count as newer than what comes in meanwhile. */
	runSave(save: () => Promise<void>) {
		const state = { backlog: this as PairBacklog, isDone: false }
		return inSave.run(state, save).finally(() => (state.isDone = true))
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
			// as many lists as fit in one save
			let size = 0
			const end = this.waiting.findIndex(({ pairs }) => (size += pairs.length) > PAIRS_PER_SAVE)
			const lists = this.waiting.splice(0, end < 0 ? this.waiting.length : end)
			const saved = this.saveAll(lists.flatMap(({ pairs }) => pairs))
			for (const { saves, end } of lists) end(Promise.all([...saves, saved]))
			await this.lastSave
		}

		this.isTakingTurns = false
	}

	private saveAll(pairs: LIDMapping[], save = this.save) {
		const users = usersOf(pairs)
		const state = { backlog: this as PairBacklog, isDone: false }
		const saved = this.lastSave
			.then(async () => {
				const errors: unknown[] = []
				for (let at = 0; at < pairs.length; at += PAIRS_PER_SAVE) {
					if (at) await takeTurn()
					// one session that can't be moved doesn't keep the other parts from being saved
					await inSave
						.run(state, () => save(pairs.slice(at, at + PAIRS_PER_SAVE)))
						.catch((err: unknown) => errors.push(err))
				}

				if (errors.length) throw errors[0]
			})
			.finally(() => (state.isDone = true))
		// whoever added the pairs gets the error
		this.lastSave = saved.catch(() => {}).then(() => void this.saving.delete(users))
		this.saving.set(users, this.lastSave)
		return saved
	}
}
