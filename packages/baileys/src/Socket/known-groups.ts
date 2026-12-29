import type { GroupMetadata } from '../Types'
import { startExpiring, stopExpiring } from '../Utils/ttl-cache'
import {
	type BinaryNode,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isJidBot,
	isJidGroup,
	isJidMetaAI
} from '../WABinary'

/** Answers to changes of a community, which can change its groups too */
const COMMUNITY_CHANGES = new Set(['links', 'unlink', 'join_linked_group'])

/** A list is asked for again after this time, also when nothing changed. */
const KEEP_MS = 60 * 60 * 1000
/** Members of all kept lists together, about 200 bytes each with what the last message worked out */
const MAX_MEMBERS = 50_000

/** What the last message to a group worked out from its members and their devices */
export type GroupDistribution = {
	meId: string
	meLid: string | undefined
	/** Every device that was looked up, in that order */
	deviceJids: string[]
	/** The places in `deviceJids` that get no copy: this connection and bots */
	leftOut: number[]
	/** Who may ask for the message again */
	recipients: Set<string> | undefined
	/** Set once a message needed it */
	hash?: string
}

/**
 * Tells whether a new lookup found the same devices. It compares what is in the lists and not the objects, as the app's
 * own cache can change those in place or return new ones.
 */
export const isSameDistribution = (
	last: GroupDistribution,
	devices: { jid: string }[],
	meId: string,
	meLid: string | undefined
) => {
	const { deviceJids } = last
	if (last.meId !== meId || last.meLid !== meLid || deviceJids.length !== devices.length) return false
	for (let i = 0; i < deviceJids.length; i++) if (deviceJids[i] !== devices[i]!.jid) return false
	return true
}

type KnownGroup = { metadata: GroupMetadata; expiresAt: number; distribution?: GroupDistribution }

type Socket = {
	ws: { on(event: string, listener: (node: BinaryNode) => void): unknown }
	groupMetadata: (jid: string) => Promise<GroupMetadata>
	registerConnectionEndHandler: (handler: () => void) => void
}

/**
 * The members of the groups this connection has sent to, so that not every message asks for them.
 *
 * WhatsApp Web changes its stored list with each notification (WAWebDBGroupParticipant). Here a notification only drops
 * the list, and the next message asks again. A list is also dropped after an own change and when WhatsApp reports missed
 * changes, and none outlives the connection. The caller has to send the hash of the devices along whenever `shared` is
 * true, and to call `forget` when WhatsApp answers with another one or refuses the message.
 */
export const makeKnownGroups = (
	{ ws, groupMetadata, registerConnectionEndHandler }: Socket,
	{ keepMs = KEEP_MS, maxMembers = MAX_MEMBERS } = {}
) => {
	const lists = new Map<string, KnownGroup>()
	/** Queries on their way. A change that arrives meanwhile removes its query, as the answer can be from before it. */
	const lookups = new Map<string, Promise<GroupMetadata>>()
	let members = 0
	/**
	 * Messages that wait for their turn, with the last answer. A list that isn't kept, such as that of an announcement
	 * group, still serves those that were waiting before its query began: their own query would have been the older one.
	 */
	const waiting = new Map<string, { count: number; answer?: { metadata: GroupMetadata; query: number } }>()
	let queries = 0

	const drop = (jid: string) => {
		const list = lists.get(jid)
		if (!list) return
		lists.delete(jid)
		members -= list.metadata.participants.length
		if (!lists.size) stopExpiring(expiring)
	}

	const expiring = {
		expire(now: number) {
			for (const [jid, { expiresAt }] of lists) if (expiresAt <= now) drop(jid)
		}
	}

	const keep = (jid: string, metadata: GroupMetadata) => {
		const size = metadata.participants.length
		// WhatsApp doesn't list all members of an announcement group. With a bot there is no hash to compare.
		const isComplete =
			!metadata.isCommunityAnnounce && !metadata.participants.some(p => isJidBot(p.id) || isJidMetaAI(p.id))
		drop(jid)
		if (!isComplete || size > maxMembers) return
		for (const oldest of lists.keys()) {
			if (members + size <= maxMembers) break
			drop(oldest)
		}

		lists.set(jid, { metadata, expiresAt: performance.now() + keepMs })
		members += size
		startExpiring(expiring)
	}

	const forget = (jid: string | undefined) => {
		if (!jid) return
		lookups.delete(jid)
		drop(jid)
		const waits = waiting.get(jid)
		if (waits) waits.answer = undefined
	}

	const forgetAll = () => {
		lookups.clear()
		for (const jid of [...lists.keys()]) drop(jid)
		for (const waits of waiting.values()) waits.answer = undefined
	}

	const lookUp = async (jid: string) => {
		const query = ++queries
		const lookup = groupMetadata(jid)
		lookups.set(jid, lookup)
		try {
			const metadata = await lookup
			if (lookups.get(jid) === lookup) {
				keep(jid, metadata)
				const waits = waiting.get(jid)
				if (waits) waits.answer = { metadata, query }
			}

			return metadata
		} finally {
			if (lookups.get(jid) === lookup) lookups.delete(jid)
		}
	}

	// These run when the stanza arrives. The notification itself waits for its turn, and a message could be sent before it.
	ws.on('CB:notification,type:w:gp2', node => {
		forget(node.attrs.from)
		for (const dirty of getBinaryNodeChildren(node, 'groups_dirty')) {
			for (const { attrs } of getBinaryNodeChildren(dirty, 'group')) forget(attrs.jid)
		}
	})
	ws.on('CB:ib', node => {
		const changed = getBinaryNodeChildren(node, 'dirty').map(({ attrs }) => attrs.type)
		if (changed.includes('groups') || changed.includes('communities')) forgetAll()
	})
	// answers to own changes
	ws.on('CB:iq,type:result', node => {
		const { from } = node.attrs
		if (!isJidGroup(from)) return
		// the answer to a query for members; after joining, <group> has only a jid
		if (getBinaryNodeChild(node, 'groups') || getBinaryNodeChild(node, 'group')?.attrs.id) return
		const [change] = getAllBinaryNodeChildren(node)
		// joining and leaving are addressed to all groups
		if (from === '@g.us' || (change && COMMUNITY_CHANGES.has(change.tag))) forgetAll()
		else forget(from)
	})
	registerConnectionEndHandler(forgetAll)

	return {
		forget,
		/** Called before a message waits for its turn. `since` goes to `get`, and `done` has to be called afterwards. */
		wait(jid: string) {
			const waits = waiting.get(jid) ?? { count: 0 }
			waits.count++
			waiting.set(jid, waits)
			return {
				since: queries,
				done() {
					if (!--waits.count) waiting.delete(jid)
				}
			}
		},
		/** Where to keep what a message worked out from this list. It goes away with the list. */
		find(jid: string, metadata: GroupMetadata | undefined): Pick<KnownGroup, 'distribution'> | undefined {
			const known = lists.get(jid)
			return known && known.metadata === metadata ? known : undefined
		},
		/**
		 * @param fresh - asks WhatsApp even when the list is known
		 * @param since - from `wait`: an answer to a later query is as new as an own one
		 */
		async get(jid: string, fresh: boolean, since = queries): Promise<{ metadata: GroupMetadata; shared: boolean }> {
			if (!fresh) {
				const known = lists.get(jid)
				if (known && known.expiresAt > performance.now()) return { metadata: known.metadata, shared: true }
				const lookup = lookups.get(jid)
				if (lookup) return { metadata: await lookup, shared: true }
			}

			const answer = waiting.get(jid)?.answer
			if (answer && answer.query > since) return { metadata: answer.metadata, shared: false }
			return { metadata: await lookUp(jid), shared: false }
		}
	}
}
