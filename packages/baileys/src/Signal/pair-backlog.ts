import { Boom } from '@hapi/boom'
import { DisconnectReason, type LIDMapping } from '../Types'
import { makeTurns, nextPass } from '../Utils/turns'
import { jidDecode } from '../WABinary'

/** A list of thousands of pairs is saved in parts of this many. */
const PAIRS_PER_PART = 256
const turns = makeTurns(1)

/** `users` holds a phone number, its LID, the next phone number and so on. Thousands of accounts can wait with thousands of pairs. */
type Part = { users: Float64Array; end: (saved: Promise<void>) => void }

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

const toPairs = (users: Float64Array) =>
	Array.from({ length: users.length / 2 }, (_, i) => ({
		pn: `${users[2 * i]}@s.whatsapp.net`,
		lid: `${users[2 * i + 1]}@lid`
	}))

/**
 * Pairs that an account has received but not saved yet, oldest first. All accounts in the process take turns to save
 * theirs. Whoever asks for one of these pairs waits until it is saved, so a pair is never used before that.
 */
export class PairBacklog {
	private parts: Part[] = []
	private saving: Promise<void> | undefined

	/** @param save - saves pairs. It must not wait for `settle`, which waits for it. */
	constructor(private readonly save: (pairs: LIDMapping[]) => Promise<void>) {}

	/** Returns when the pairs are saved. Throws if they can't be saved, or if the socket ends before. */
	async add(pairs: LIDMapping[]) {
		const users = toUsers(pairs)
		if (!users) return this.save(pairs)

		const saved: Promise<void>[] = []
		for (let at = 0; at < users.length; at += 2 * PAIRS_PER_PART) {
			saved.push(
				new Promise(end => {
					const part = { users: users.slice(at, at + 2 * PAIRS_PER_PART), end }
					this.parts.push(part)
					void this.saveInTurn(part)
				})
			)
		}

		await Promise.all(saved)
	}

	/** Waits until the pairs of these users are saved. The older ones are saved before, so the last pair of a user wins. */
	settle(jids: string[]): Promise<void> | undefined {
		if (!this.parts.length) return
		const wanted = new Set(jids.map(numberOf))
		const last = this.parts.map(({ users }) => users.some(user => wanted.has(user))).lastIndexOf(true)
		if (last >= 0) return this.saveUpTo(this.parts[last]!)
	}

	/** Forgets what isn't saved. */
	close() {
		const error = new Boom('Socket ended before the pairs were saved', {
			statusCode: DisconnectReason.connectionClosed
		})
		for (const { end } of this.parts.splice(0)) end(Promise.reject(error))
	}

	private async saveInTurn(part: Part) {
		await turns()
		await this.saveUpTo(part)
	}

	private async saveUpTo(part: Part) {
		while (this.parts.includes(part)) {
			this.saving ??= this.saveFirst(this.parts[0]!).finally(() => (this.saving = undefined))
			await this.saving
			if (this.parts.includes(part)) await nextPass()
		}
	}

	private async saveFirst(part: Part) {
		const saved = this.save(toPairs(part.users))
		// whoever added the pairs gets the error
		await saved.catch(() => {})
		if (this.parts[0] === part) this.parts.shift()
		part.end(saved)
	}
}
