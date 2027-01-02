import { AsyncLocalStorage } from 'async_hooks'
import { proto } from 'protococktail'
import type { LIDMappingStore } from '../Signal/lid-mapping'
import type { ChatMutation, MessageSecretRecord, SignalKeyStore, WAMessage, WAMessageKey } from '../Types'
import {
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	META_AI_BOT_JID
} from '../WABinary'
import { isBotJid } from './bot-message'
import { OnDemandLRU } from './bounded-lru'
import { describeError } from './describe-error'
import { getFutureProofMessage } from './future-proof-message'
import { toNumber, unixTimestampSeconds } from './generics'
import { LiveMap } from './live-map'
import type { ILogger } from './logger'
import { nextTurn } from './map-yielding'
import { getMessageSecret, type MessageAddonParent, toMessageSecretBytes } from './message-addon'
import { getContentType, normalizeMessageContent } from './messages'

/** Records written to the key store in one `set` call */
const WRITE_CHUNK_SIZE = 500

/** Writes that take longer than this together let the event loop go on before the next one */
const MAX_TURN_MS = 5

/** Secrets kept in memory so recent parents resolve without a key store read */
const RECENT_SECRETS_SIZE = 1024

/** First and longest wait before retrying key store writes or deletes that failed */
const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 60_000

/** WhatsApp Web deletes status messages, and with them their secrets, 24 hours after they were posted */
const STATUS_LIFETIME_S = 24 * 60 * 60

const copySecret = (bytes: Uint8Array): Buffer => {
	// Allocate unpooled so 32-byte long-lived secrets do not pin 8 KB Buffer.poolSize slabs
	const copy = Buffer.allocUnsafeSlow(bytes.length)
	copy.set(bytes)
	return copy
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}

	return true
}

/** Same normalisation as the addon resolver: no device or agent, hosted domains on their plain server */
const toPlainJid = (jid: string) => {
	const decoded = jidDecode(jid)
	if (!decoded) return ''
	if (isHostedLidUser(jid)) return jidEncode(decoded.user, 'lid')
	if (isHostedPnUser(jid)) return jidEncode(decoded.user, 's.whatsapp.net')
	return jidNormalizedUser(jid)
}

/**
 * Escapes the id separator and every character a bundled or file-based key store
 * may rewrite: `:` `/` `\` (useMultiFileAuthState), Windows-reserved file name
 * characters, control characters and `%` itself.
 */
export const escapeIdPart = (part: string) =>
	part.replace(/[%_:/\\<>"|?*\u0000-\u001f]/g, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

/**
 * Reads the disappearing messages timer a message was sent with.
 *
 * @param message - the content
 * @returns the seconds, or `undefined` if the message carries no timer. A status carries none, though it ends too
 */
export const getEphemeralExpiration = (message: proto.IMessage | null | undefined) => {
	const content = normalizeMessageContent(message)
	const type = content ? getContentType(content) : undefined
	const inner = type ? (content![type] as { contextInfo?: proto.IContextInfo | null } | null | undefined) : undefined
	return typeof inner === 'object' ? inner?.contextInfo?.expiration || undefined : undefined
}

/**
 * When WhatsApp Web would delete the message, and so its secret: 24 hours after
 * posting for a status, after the disappearing-message timer for a message in a
 * disappearing chat, never otherwise
 */
const getExpiry = (key: WAMessageKey, timestampS: number | undefined, ephemeralS: number | undefined) => {
	if (!timestampS) return undefined
	if (key.remoteJid && isJidStatusBroadcast(key.remoteJid)) return timestampS + STATUS_LIFETIME_S
	return ephemeralS ? timestampS + ephemeralS : undefined
}

/**
 * Key store id of the `message-secret` record for a message: chat, sender and
 * message id, joined with `_`. Chat and sender are user JIDs without device; for
 * messages we sent the sender is our own PN user. Lookups by the LID/PN alternate
 * of the chat or sender produce a different id, so callers try both forms.
 *
 * Returns undefined when the key is incomplete, or when it is ours and `meId` is not known.
 *
 * @param key - the message
 * @param meId - your own JID
 * @returns the ID, or `undefined`
 */
export const getMessageSecretKeyId = (key: WAMessageKey, meId: string | undefined): string | undefined => {
	if (!key.id || !key.remoteJid) return undefined
	const chat = toPlainJid(key.remoteJid)
	const senderJid = key.fromMe ? meId : key.participant || key.remoteJid
	const sender = senderJid ? toPlainJid(senderJid) : ''
	if (!chat || !sender) return undefined
	return [chat, sender, key.id].map(escapeIdPart).join('_')
}

/** `@Meta AI`, or its number, in the text of a prompt that doesn't list the bot as mentioned */
const META_AI_IN_TEXT = new RegExp(`@(?:Meta AI|${jidDecode(META_AI_BOT_JID)!.user})`, 'i')

/** Whether a message usually gets addons: votes and answers for polls and events, and the reply of a bot to a prompt */
const expectsAddons = (key: WAMessageKey, message: proto.IMessage | null | undefined) => {
	if (isBotJid(key.remoteJid ?? undefined)) return true

	// a prompt can be marked at any depth of the wrappers around it
	let content = message
	for (let i = 0; i < 5 && content; i++) {
		if (content.botInvokeMessage || content.messageContextInfo?.botMetadata) return true
		const inner = content.deviceSentMessage ?? getFutureProofMessage(content)
		if (!inner) break
		content = inner.message
	}

	const type = content && getContentType(content)
	if (!content || !type) return false
	if (type.startsWith('pollCreationMessage') || type === 'eventMessage') return true

	const inner = content[type]
	const { text, caption, contextInfo } = (typeof inner === 'object' && inner ? inner : {}) as {
		text?: string | null
		caption?: string | null
		contextInfo?: proto.IContextInfo | null
	}
	return (
		META_AI_IN_TEXT.test(content.conversation || text || caption || '') ||
		isBotJid(contextInfo?.participant ?? undefined) ||
		!!contextInfo?.mentionedJid?.some(isBotJid)
	)
}

/**
 * Keeps the `messageSecret` of messages Baileys sends, receives and syncs in the
 * auth key store under the `message-secret` type, so addons to those messages
 * (poll votes, event responses, encrypted reactions and comments, edits, bot
 * replies) decrypt without the app's `getMessage`.
 *
 * Writes are synchronous in memory and batched to the key store on the next
 * tick, outside any key store transaction. Storage errors are logged and never
 * reach message processing.
 *
 * Retention follows WhatsApp Web, which keeps a message's secret on the message
 * itself and loses it when the message goes. A secret is deleted when its
 * message is revoked or deleted for me, and when its chat is cleared or deleted
 * (up to the range the action covers). Secrets of disappearing messages and
 * statuses are deleted on the first lookup after the message would have
 * expired. There is no age limit otherwise. whatsmeow, for comparison, keeps
 * secrets until the device is removed.
 */
export class MessageSecretStore {
	private readonly recent = new OnDemandLRU<string, MessageSecretRecord>(RECENT_SECRETS_SIZE)
	private pending = new LiveMap<string, MessageSecretRecord>()
	/** records taken from `pending` by the running flush, readable until their write is done */
	private inFlight = new LiveMap<string, MessageSecretRecord>()
	/** ids whose key store delete failed; retried with the next flush unless a newer record replaced them */
	private failedDeletes = new Set<string>()
	/** key store reads that are running. What is deleted meanwhile is neither cached nor returned */
	private reads = new Set<{ id: string; isDeleted: boolean }>()
	private flushScheduled = false
	private retryTimer: ReturnType<typeof setTimeout> | undefined
	private retryDelayMs = RETRY_MIN_MS
	private closed = false
	/** the records that each caller of `whenSaved` still waits for */
	private saveWaiters?: { ids: Set<string>; resolve: () => void }[]
	/** runs key store writes in the context the store was created in, so a write never joins a caller's transaction */
	private readonly runDetached = AsyncLocalStorage.snapshot()
	/** key store writes and deletes run one at a time, so a delete is never overtaken by an older write */
	private writes: Promise<void> = Promise.resolve()
	/** chat id prefixes waiting for deletion, with the range end or undefined for the whole chat */
	private chatDeletes = new Map<string, number | undefined>()
	private chatDeleteRun: Promise<void> | undefined

	constructor(
		private readonly keys: SignalKeyStore,
		private readonly getMeId: () => string | undefined,
		private readonly logger?: ILogger,
		/** resolves LID/PN alternates, so deletes also reach records stored under the other form */
		private readonly lidMapping?: Pick<LIDMappingStore, 'getLIDForPN' | 'getPNForLID'>,
		/** keep the secret of every message, or only of polls, events and prompts for a bot */
		private readonly keepsAll = true,
		/** whether writes may be spread over several turns of the event loop, as nothing waits for them */
		private readonly mayPause: () => boolean = () => false
	) {}

	/** Store the secret of one message, if it carries one. Never throws. */
	remember(
		key: WAMessageKey,
		message: proto.IMessage | null | undefined,
		timestampS?: number,
		ephemeralS = getEphemeralExpiration(message)
	) {
		try {
			if (!key.remoteJid || isJidNewsletter(key.remoteJid)) return
			const secret = getMessageSecret(message)
			if (secret?.length !== 32) return
			if (!this.keepsAll && !expectsAddons(key, message)) return
			const id = getMessageSecretKeyId(key, this.getMeId())
			if (!id) return

			const existing = this.recent.get(id) ?? this.pending.get(id) ?? this.inFlight.get(id)
			const sameSecret = !!existing && sameBytes(existing.secret, secret)
			const record: MessageSecretRecord = { secret: sameSecret ? existing.secret : copySecret(secret) }
			// a later pass of the same message may add the send time or expiry the first one lacked
			const ts = timestampS || (sameSecret ? existing.timestampS : undefined)
			if (ts) record.timestampS = ts
			const expiresAtS = getExpiry(key, ts, ephemeralS) || (sameSecret ? existing.expiresAtS : undefined)
			if (expiresAtS) record.expiresAtS = expiresAtS
			// the same message often passes twice: once when sent and again as our own upsert
			if (sameSecret && existing.timestampS === record.timestampS && existing.expiresAtS === record.expiresAtS) return

			// a newer record replaces a delete that is still waiting for a retry
			this.failedDeletes.delete(id)
			this.recent.set(id, record)
			this.pending.set(id, record)
			this.scheduleFlush()
		} catch (err) {
			this.logger?.warn({ err: describeError(err), msgId: key.id }, 'failed to queue message secret')
		}
	}

	/** Store the secrets of received or synced messages. Never throws. */
	rememberMessages(messages: Iterable<WAMessage>) {
		for (const msg of messages) {
			const ts = msg.messageTimestamp ? toNumber(msg.messageTimestamp) : undefined
			this.remember(msg.key, msg.message, ts || undefined, msg.ephemeralDuration || getEphemeralExpiration(msg.message))
		}
	}

	/** The stored parent for a message key, from memory or the key store. Never throws. */
	async get(key: WAMessageKey): Promise<MessageAddonParent | undefined> {
		try {
			const id = getMessageSecretKeyId(key, this.getMeId())
			if (!id) return undefined
			if (this.failedDeletes.has(id)) return undefined
			let record = this.recent.get(id) ?? this.pending.get(id) ?? this.inFlight.get(id)
			if (!record) {
				const read = { id, isDeleted: false }
				this.reads.add(read)
				let stored: MessageSecretRecord | undefined
				try {
					stored = (await this.keys.get('message-secret', [id]))[id]
				} finally {
					this.reads.delete(read)
				}

				// a record stored meanwhile wins; after a delete during the read, the read may be stale
				record = this.recent.get(id) ?? this.pending.get(id)
				if (!record && !read.isDeleted && stored) {
					const secret = toMessageSecretBytes(stored.secret)
					if (secret?.length !== 32) return undefined
					record = { ...stored, secret: copySecret(secret) }
					this.recent.set(id, record)
				}

				if (!record) return undefined
			}

			if (record.expiresAtS && record.expiresAtS <= unixTimestampSeconds()) {
				this.drop([id])
				return undefined
			}

			const secret = toMessageSecretBytes(record.secret)
			return secret?.length === 32 ? { messageSecret: secret, timestampS: record.timestampS } : undefined
		} catch (err) {
			this.logger?.warn({ err: describeError(err), msgId: key.id }, 'failed to read stored message secret')
			return undefined
		}
	}

	/**
	 * Write queued secrets to the key store now, and retry deletes that failed.
	 * Secrets whose write failed stay queued, and a retry is scheduled with a
	 * growing delay while anything is left. Never throws
	 */
	flush() {
		return this.serial(async () => {
			if (this.failedDeletes.size) {
				try {
					await this.deleteNow([...this.failedDeletes])
				} catch (err) {
					this.logger?.warn({ err: describeError(err) }, 'failed to retry message secret deletes')
				}
			}

			await this.flushPending()

			if (this.pending.size || this.failedDeletes.size) {
				this.scheduleRetry()
			} else {
				clearTimeout(this.retryTimer)
				this.retryTimer = undefined
				this.retryDelayMs = RETRY_MIN_MS
			}
		})
	}

	/**
	 * Writes what is queued when the connection ends, before the app may close its key store. A synchronous key store
	 * gets everything; a slower one goes on in the background
	 */
	async finish() {
		// the app can end the connection inside a transaction, which may roll back or be over already
		await Promise.race([this.runDetached(() => this.flush()), nextTurn()])
	}

	/** Waits until the secrets queued so far are in the key store or deleted, however long the store fails. */
	whenSaved(): Promise<void> | undefined {
		if (!this.pending.size && !this.inFlight.size) return
		const ids = new Set([...this.inFlight.keys(), ...this.pending.keys()])
		return new Promise(resolve => (this.saveWaiters ??= []).push({ ids, resolve }))
	}

	private settle(settled: string[]) {
		this.saveWaiters = this.saveWaiters?.filter(({ ids, resolve }) => {
			// a newer record of the same message is still to be written
			for (const id of settled) if (!this.pending.has(id)) ids.delete(id)
			if (!ids.size) resolve()
			return ids.size
		})
	}

	private async flushPending() {
		const failed = new Map<string, MessageSecretRecord>()
		let turnStartedAt = performance.now()
		try {
			while (this.pending.size) {
				// Snapshot the batch before awaiting the store. A lookup can expire a record mid-write.
				const entries = [...this.pending]
				if (!this.inFlight.size) {
					this.inFlight = this.pending
				} else {
					for (const [id, record] of entries) this.inFlight.set(id, record)
				}

				this.pending = new LiveMap()
				for (let i = 0; i < entries.length; i += WRITE_CHUNK_SIZE) {
					// a history sync brings thousands of secrets, and a synchronous key store such as SQLite would hold up
					// the event loop until all are written
					if (i && this.mayPause() && performance.now() - turnStartedAt >= MAX_TURN_MS) {
						await nextTurn()
						turnStartedAt = performance.now()
					}

					const end = Math.min(i + WRITE_CHUNK_SIZE, entries.length)
					const saved = await this.write(entries, i, end)
					if (saved && !failed.size) continue

					// A newer write supersedes any failure of the same id earlier in this flush.
					this.recordChunkResult(failed, entries, i, end, saved)
				}
			}

			// requeued after the loop, so a failing store is not retried in a tight loop
			for (const [id, record] of failed) {
				this.pending.set(id, record)
			}
		} finally {
			this.inFlight.clear()
		}
	}

	private recordChunkResult(
		failed: Map<string, MessageSecretRecord>,
		entries: [string, MessageSecretRecord][],
		start: number,
		end: number,
		saved: boolean
	) {
		for (let j = start; j < end; j++) {
			const [id, record] = entries[j]!
			if (saved) failed.delete(id)
			else failed.set(id, record)
		}
	}

	/** One key store write. Returns false when it failed */
	private async write(entries: [string, MessageSecretRecord][], start: number, end: number) {
		try {
			const records: Record<string, MessageSecretRecord> = {}
			for (let i = start; i < end; i++) {
				const [id, record] = entries[i]!
				records[id] = record
			}

			await this.keys.set({ 'message-secret': records })
			// a waiter that comes during the next write must not wait for these
			for (let i = start; i < end; i++) this.inFlight.delete(entries[i]![0])
			this.settle(Object.keys(records))
			return true
		} catch (err) {
			this.logger?.warn({ err: describeError(err), count: end - start }, 'failed to store message secrets')
			return false
		}
	}

	/** A reusable socket can retry failed writes again once it reconnects. */
	reopen() {
		if (!this.closed) return
		this.closed = false
		if (this.pending.size || this.failedDeletes.size) this.scheduleFlush()
	}

	/** Stop retrying failed writes, e.g. when the socket ends. Queued writes still go out with a flush. */
	close() {
		this.closed = true
		clearTimeout(this.retryTimer)
		this.retryTimer = undefined
	}

	/**
	 * Delete the secrets of these messages, as WhatsApp Web does when a message
	 * is revoked or deleted for me. Also deletes records stored under the
	 * LID/PN alternate of the chat or sender. A group message key without a
	 * participant deletes every sender's record with that id in the chat.
	 * Never throws
	 */
	forget(keys: WAMessageKey[]) {
		return this.runDetached(() =>
			this.serial(async () => {
				try {
					const ids = new Set<string>()
					for (const key of keys) {
						for (const id of await this.idsOf(key)) ids.add(id)
					}

					await this.deleteNow([...ids])
				} catch (err) {
					this.logger?.warn({ err: describeError(err) }, 'failed to delete message secrets')
				}
			})
		)
	}

	/**
	 * Delete the secrets of a chat, as WhatsApp Web does when a chat is cleared
	 * or deleted. With `untilS`, only messages sent at or before that time are
	 * affected, like the action's message range; records without a send time
	 * are deleted too. Needs `listIds` on the key store to reach records that
	 * are no longer in memory. Never throws
	 */
	forgetChat(jid: string, untilS?: number) {
		return this.runDetached(async () => {
			try {
				for (const chat of await this.forms(jid)) {
					const prefix = `${escapeIdPart(chat)}_`
					// a delete of the whole chat wins over a range, a later range end over an earlier one
					const queued = this.chatDeletes.get(prefix)
					const whole = !untilS || (this.chatDeletes.has(prefix) && queued === undefined)
					this.chatDeletes.set(prefix, whole ? undefined : Math.max(queued ?? 0, untilS))
				}
			} catch (err) {
				this.logger?.warn(
					{ err: describeError(err), server: jidDecode(jid)?.server },
					'failed to queue message secret delete of chat'
				)
			}

			// one key store scan for every chat queued meanwhile, e.g. during an initial app state sync
			this.chatDeleteRun ??= this.serial(() => this.deleteQueuedChats())
			return this.chatDeleteRun
		})
	}

	/**
	 * Apply an app state mutation that deletes messages on WhatsApp: delete for
	 * me, clear chat and delete chat. Other mutations are ignored. Never throws
	 */
	applySyncAction({ syncAction, index, operation }: ChatMutation) {
		// Retracting a delete or clear mutation must not drop secrets.
		if (operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
			return Promise.resolve()
		}

		const action = syncAction?.value
		const [type, jid, msgId, fromMe, participant] = index
		if (!jid) return Promise.resolve()
		if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
			if (!msgId) return Promise.resolve()
			return this.forget([
				{
					remoteJid: jid,
					id: msgId,
					fromMe: fromMe === '1',
					participant: participant && participant !== '0' ? participant : undefined
				}
			])
		}

		const range = action?.clearChatAction?.messageRange ?? action?.deleteChatAction?.messageRange
		if (action?.clearChatAction || type === 'clearChat' || action?.deleteChatAction || type === 'deleteChat') {
			// the clear keeps starred messages (WAWebClearChatSync index). Which ones is not known here,
			// so every secret of the chat stays, or votes on a starred poll could no longer be read
			if (type === 'clearChat' && msgId === '0') return Promise.resolve()

			// same bound as the chat range check in chat-utils
			const bound = range?.lastMessageTimestamp || range?.lastSystemMessageTimestamp
			const until = bound ? toNumber(bound) : undefined
			return this.forgetChat(jid, until || undefined)
		}

		return Promise.resolve()
	}

	private async deleteQueuedChats() {
		const queued = this.chatDeletes
		this.chatDeletes = new Map()
		this.chatDeleteRun = undefined
		try {
			// escaped id parts never contain `_`, so the chat part ends at the first one
			const chatOf = (id: string) => id.slice(0, id.indexOf('_') + 1)
			const ids = await this.findIds(id => queued.has(chatOf(id)))
			const bounded = ids.filter(id => queued.get(chatOf(id)) !== undefined)
			const records = bounded.length ? await this.read(bounded) : {}
			await this.deleteNow(
				ids.filter(id => {
					const untilS = queued.get(chatOf(id))
					const ts = records[id]?.timestampS
					return untilS === undefined || !ts || ts <= untilS
				})
			)
		} catch (err) {
			this.logger?.warn({ err: describeError(err), chats: queued.size }, 'failed to delete message secrets of chats')
		}
	}

	/** Record ids a message key may be stored under */
	private async idsOf(key: WAMessageKey): Promise<string[]> {
		if (!key.id || !key.remoteJid) return []
		const chats = await this.forms(key.remoteJid)
		const isGroup = isJidGroup(key.remoteJid)
		if (isGroup && !key.fromMe && !key.participant) {
			// the sender is unknown: every record with this message id in the chat
			const suffix = `_${escapeIdPart(key.id)}`
			const prefixes = chats.map(chat => `${escapeIdPart(chat)}_`)
			return this.findIds(id => id.endsWith(suffix) && prefixes.some(p => id.startsWith(p)))
		}

		const meId = this.getMeId()
		const senders = key.fromMe ? [meId] : await this.forms(key.participant || key.remoteJid)
		const ids: string[] = []
		for (const chat of chats) {
			for (const sender of senders) {
				// in a 1:1 chat the other side is both chat and sender, so their forms move together
				if (!isGroup && !key.fromMe && chat !== sender) continue
				const id = getMessageSecretKeyId({ remoteJid: chat, participant: sender, fromMe: key.fromMe, id: key.id }, meId)
				if (id) ids.push(id)
			}
		}

		return ids
	}

	/** Every form of a user or chat JID: itself and its LID/PN alternate, without device */
	private async forms(jid: string) {
		const plain = toPlainJid(jid)
		if (!plain) return []
		let alt: string | null | undefined
		try {
			if (isLidUser(plain)) alt = await this.lidMapping?.getPNForLID(plain)
			else if (isPnUser(plain)) alt = await this.lidMapping?.getLIDForPN(plain)
		} catch (err) {
			this.logger?.debug({ err: describeError(err), jid }, 'LID/PN lookup for message secret delete failed')
		}

		const altPlain = alt ? toPlainJid(alt) : ''
		return altPlain && altPlain !== plain ? [plain, altPlain] : [plain]
	}

	/** Ids in memory, queued or in the key store that match */
	private async findIds(match: (id: string) => boolean) {
		const ids = new Set<string>()
		for (const id of this.recent.keys()) if (match(id)) ids.add(id)
		for (const id of this.pending.keys()) if (match(id)) ids.add(id)
		if (this.keys.listIds) {
			for await (const id of this.keys.listIds('message-secret')) if (match(id)) ids.add(id)
		} else {
			this.logger?.debug('key store has no listIds, only message secrets in memory are deleted')
		}

		return [...ids]
	}

	private async read(ids: string[]) {
		const out: { [id: string]: MessageSecretRecord | undefined } = {}
		for (let i = 0; i < ids.length; i += WRITE_CHUNK_SIZE) {
			const chunk = ids.slice(i, i + WRITE_CHUNK_SIZE)
			const stored = await this.keys.get('message-secret', chunk)
			for (const id of chunk) out[id] = this.pending.get(id) ?? stored[id] ?? this.recent.get(id)
		}

		return out
	}

	/** Deletes records from memory, and keeps the reads that are running from bringing them back */
	private forgetNow(ids: string[]) {
		for (const id of ids) {
			this.recent.delete(id)
			this.pending.delete(id)
			this.inFlight.delete(id)
			for (const read of this.reads) if (read.id === id) read.isDeleted = true
		}

		this.settle(ids)
	}

	/** Delete records now. Ids whose delete failed or was not attempted are kept for a retry */
	private async deleteNow(ids: string[]) {
		if (!ids.length) return
		this.forgetNow(ids)
		for (const id of ids) this.failedDeletes.delete(id)

		for (let i = 0; i < ids.length; i += WRITE_CHUNK_SIZE) {
			const chunk = Object.fromEntries(ids.slice(i, i + WRITE_CHUNK_SIZE).map(id => [id, null]))
			try {
				await this.keys.set({ 'message-secret': chunk })
			} catch (err) {
				// skip ids a newer record replaced meanwhile, the write of that record wins
				for (const id of ids.slice(i)) {
					if (!this.recent.has(id) && !this.pending.has(id)) this.failedDeletes.add(id)
				}

				this.scheduleRetry()
				throw err
			}
		}

		this.logger?.debug({ count: ids.length }, 'deleted message secrets')
	}

	/** Delete records in the background. Never throws */
	private drop(ids: string[]) {
		this.forgetNow(ids)

		void this.runDetached(() =>
			this.serial(() =>
				// an id stored again since the drop holds a newer record, which is kept
				this.deleteNow(ids.filter(id => !this.recent.has(id) && !this.pending.has(id))).catch(err =>
					this.logger?.warn({ err: describeError(err) }, 'failed to delete expired message secrets')
				)
			)
		)
	}

	private serial<T>(task: () => Promise<T>): Promise<T> {
		const run = this.writes.then(task, task)
		this.writes = run.then(
			() => undefined,
			() => undefined
		)
		return run
	}

	private scheduleRetry() {
		if (this.closed || this.retryTimer) return
		const delay = this.retryDelayMs
		this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS)
		this.retryTimer = setTimeout(
			() =>
				this.runDetached(() => {
					this.retryTimer = undefined
					void this.flush()
				}),
			delay
		)
		this.retryTimer.unref?.()
	}

	private scheduleFlush() {
		if (this.flushScheduled) return
		this.flushScheduled = true
		setImmediate(() =>
			this.runDetached(() => {
				this.flushScheduled = false
				void this.flush()
			})
		)
	}
}
