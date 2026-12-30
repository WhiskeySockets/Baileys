import { jidNormalizedUser } from '../WABinary'
import { LiveMap } from './live-map'

/** A person or group without a device, which is what most chats already are */
const PLAIN_CHAT = /^[^@:_]+@(?:s\.whatsapp\.net|lid|g\.us)$/

/**
 * The chat in which the app gets a message (see `cleanMessage`). Every device of a contact writes in the same chat,
 * so their messages wait for each other. Everything that locks a chat in `messageMutex` uses this key.
 */
export const getChatKey = (jid: string | null | undefined) => {
	if (jid && PLAIN_CHAT.test(jid)) return jid
	const normalized = jidNormalizedUser(jid ?? undefined)
	if (!normalized) return '__no-chat__'
	if (normalized.endsWith('@hosted.lid')) return `${normalized.slice(0, -11)}@lid`
	if (normalized.endsWith('@hosted')) return `${normalized.slice(0, -7)}@s.whatsapp.net`
	return normalized
}

/** Maximum time that messages of a chat wait for earlier ones, counted once for all that wait together */
const MAX_WAIT_MS = 1_000
/** Maximum number of later messages allowed to queue behind a lookup in one chat */
const MAX_WAITERS = 32

/** The place of a message in its chat, from its arrival until it is handed to the lock of the chat */
export class ChatOrderSlot {
	prev: ChatOrderSlot | undefined = undefined
	next: ChatOrderSlot | undefined = undefined
	/** wakes the message behind this one */
	waiter: (() => void) | undefined = undefined
	done = false
	/** its lookup is over, so it goes on by itself as soon as it is first */
	isReady = false

	constructor(
		private readonly order: ChatOrder,
		readonly chat: string,
		/** the connection that the message came from */
		readonly connection: number
	) {}

	/** @returns undefined if no earlier message is in the way */
	waitForTurn(): Promise<void> | undefined {
		this.isReady = true
		return this.done || !this.prev ? undefined : this.wait()
	}

	release() {
		if (!this.done) this.order.release(this)
	}

	private async wait() {
		while (!this.done && this.prev) {
			const { prev } = this
			await new Promise<void>(resolve => {
				prev.waiter = resolve
			})
		}
	}
}

/** The messages of a chat while more than one is on its way */
type Chain = {
	head: ChatOrderSlot
	tail: ChatOrderSlot
	length: number
	/** set when the first message starts to wait, until the queue is empty */
	deadline: NodeJS.Timeout
}

/**
 * Keeps the messages of each chat in the order they arrived while their senders are looked up, which happens outside
 * the lock of the chat. Each chat has one deadline for everything that waits in it, and a limit on how many wait, so
 * slow lookups can't add up. Most messages are alone in their chat, and then there is only their slot.
 */
export class ChatOrder {
	/** a message that is alone in its chat, kept here as long as there is room, so it needs no `Map` */
	private lone: ChatOrderSlot | undefined
	private readonly chats = new LiveMap<string, ChatOrderSlot | Chain>()

	/** Whether no message of the chat is on its way */
	isFree(chat: string) {
		return !this.find(chat)
	}

	reserve(chat: string, connection: number) {
		const slot = new ChatOrderSlot(this, chat, connection)
		const found = this.find(chat)
		if (!found) {
			if (this.lone) this.chats.set(chat, slot)
			else this.lone = slot
			return slot
		}

		const chain = found instanceof ChatOrderSlot ? this.startChain(found) : found
		slot.prev = chain.tail
		chain.tail.next = slot
		chain.tail = slot
		chain.length++
		this.limitWaiters(chain)
		return slot
	}

	release(slot: ChatOrderSlot) {
		const chain = this.remove(slot)
		if (chain) this.limitWaiters(chain)
	}

	/** Lets everything go on, in order */
	releaseAll() {
		if (this.lone) this.remove(this.lone)
		for (const found of [...this.chats.values()]) {
			if (found instanceof ChatOrderSlot) this.remove(found)
			else this.releaseChain(found)
		}
	}

	private find(chat: string) {
		return this.lone?.chat === chat ? this.lone : this.chats.get(chat)
	}

	private startChain(first: ChatOrderSlot) {
		const deadline = setTimeout(() => this.releaseChain(chain), MAX_WAIT_MS)
		deadline.unref?.()
		const chain: Chain = { head: first, tail: first, length: 1, deadline }
		if (this.lone === first) this.lone = undefined
		this.chats.set(first.chat, chain)
		return chain
	}

	private releaseChain(chain: Chain) {
		while (chain.length) this.remove(chain.head)
	}

	/** A first message that is ready is left to go on, or a later one could overtake it. */
	private limitWaiters(chain: Chain) {
		while (chain.length - 1 > MAX_WAITERS && !chain.head.isReady) this.remove(chain.head)
	}

	private remove(slot: ChatOrderSlot) {
		slot.done = true
		if (this.lone === slot) {
			this.lone = undefined
			return
		}

		const found = this.chats.get(slot.chat)
		if (!found || found instanceof ChatOrderSlot) {
			this.chats.delete(slot.chat)
			return
		}

		if (slot.prev) slot.prev.next = slot.next
		else if (slot.next) found.head = slot.next

		if (slot.next) slot.next.prev = slot.prev
		else if (slot.prev) found.tail = slot.prev

		if (!--found.length) {
			clearTimeout(found.deadline)
			this.chats.delete(slot.chat)
		}

		slot.prev = undefined
		slot.next = undefined
		const wake = slot.waiter
		slot.waiter = undefined
		wake?.()
		return found
	}
}
