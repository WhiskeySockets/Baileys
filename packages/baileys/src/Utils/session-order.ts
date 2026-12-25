import { peekOtherUser } from '../Signal/lid-mapping'
import type { SignalRepositoryWithLIDStore } from '../Types'
import { type BinaryNode, getBinaryNodeChildren, isHostedLidUser, isLidUser, jidDecode } from '../WABinary'

type Step = {
	/** arrival number, earlier steps have a lower one */
	order: number
	keys: string[]
	/** unfinished earlier steps that share a key */
	earlier: Step[]
	task: () => Promise<void>
	/** resolves when what this and the earlier steps need first is there; never rejects */
	ready?: Promise<void>
	result?: Promise<void>
}

/**
 * Keeps work that shares a key in arrival order, while the caller decides when each piece runs.
 *
 * Messages of one device in several chats use one Signal session, which reads them reliably only in the order they were
 * sent. Each chat handles its messages one by one, so a busy chat can hold a message back while another chat goes on.
 * Decrypting everything on arrival would use up the keys of messages that are not handled yet, and the server's
 * second copy of them could not be read after a crash. So a message is decrypted when its chat gets to it, or right
 * before a later message of the same session that would otherwise overtake it.
 */
export class SessionOrder {
	private readonly latest = new Map<string, Step>()
	private count = 0

	/** How many keys have unfinished work */
	get size() {
		return this.latest.size
	}

	/**
	 * Takes the place of a task in the order. Call it synchronously on arrival.
	 *
	 * @param keys - what the task must stay in order with
	 * @param task - the work, it runs once
	 * @param prepared - what the task needs first. The task must check itself whether it failed.
	 * @returns `run` runs the task after every earlier one that shares a key, starting those if needed. Wait for `ready`
	 * before you take a lock for `run`: it resolves when nothing that `run` starts has to wait for `prepared` any more.
	 */
	add(keys: string[], task: () => Promise<void>, prepared?: Promise<unknown>) {
		const earlier = new Set<Step>()
		for (const key of keys) {
			const step = this.latest.get(key)
			if (step) earlier.add(step)
		}

		const step: Step = { order: this.count++, keys, earlier: [...earlier], task }
		const waitFor = [prepared, ...step.earlier.map(({ ready }) => ready)].filter(promise => !!promise)
		if (waitFor.length) {
			step.ready = Promise.allSettled(waitFor).then(() => {
				step.ready = undefined
			})
		}

		for (const key of keys) {
			this.latest.set(key, step)
		}

		return { ready: step.ready, run: () => this.run(step) }
	}

	private run(step: Step): Promise<void> {
		if (step.result) return step.result

		// Collected in a loop, as thousands of messages may wait behind a busy chat.
		const steps = new Set([step])
		for (const { earlier } of steps) {
			for (const other of earlier) {
				if (!other.result) steps.add(other)
			}
		}

		for (const next of [...steps].sort((a, b) => a.order - b.order)) {
			next.result = this.runStep(next)
			// its own caller may ask for the result only later
			next.result.catch(() => {})
		}

		return step.result!
	}

	private async runStep(step: Step) {
		try {
			for (const { result } of step.earlier) {
				// the failure of an earlier step belongs to its own caller
				await result!.catch(() => {})
			}

			await step.task()
		} finally {
			step.earlier = []
			for (const key of step.keys) {
				if (this.latest.get(key) === step) this.latest.delete(key)
			}
		}
	}
}

/**
 * Names the Signal session a message is decrypted with, under each address its sender is known by.
 *
 * @param node - the message stanza
 * @param sender - the sending device, whether it is one of ours, and the other address the stanza gives for the chat or sender
 * @param lidMapping - only its memory is read, not the key store
 * @param scope - `'status'` for the separate status sessions
 * @returns the keys for `SessionOrder`, empty if the message uses no such session
 */
export const getSessionOrderKeys = (
	node: BinaryNode,
	{ author, fromMe, alt }: { author: string; fromMe: boolean; alt: string | undefined },
	lidMapping: SignalRepositoryWithLIDStore['lidMapping'],
	scope: 'status' | undefined
): string[] => {
	if (!getBinaryNodeChildren(node, 'enc').some(({ attrs }) => attrs.type === 'pkmsg' || attrs.type === 'msg')) {
		return []
	}

	const suffix = `:${jidDecode(author)?.device ?? 0}:${scope ?? ''}`
	// here `alt` is the other person of the chat, and both addresses of our own device are known
	if (fromMe) return [`me${suffix}`]

	// The stanza names the other address without the device. Users of phone numbers and of LIDs are kept apart.
	const keys = new Set<string>()
	for (const jid of [author, alt]) {
		const user = jidDecode(jid)?.user
		if (!user) continue
		const isLid = isLidUser(jid) || isHostedLidUser(jid)
		const kind = isLid ? 'lid' : 'pn'
		keys.add(`${kind}:${user}${suffix}`)
		const otherUser = peekOtherUser(lidMapping, kind, user)
		if (otherUser) keys.add(`${isLid ? 'pn' : 'lid'}:${otherUser}${suffix}`)
	}

	return [...keys]
}
