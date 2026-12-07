import { AsyncLocalStorage } from 'async_hooks'
import { LRUCache } from 'lru-cache'
import type { proto } from 'protococktail'
import type { MessageSecretRecord, SignalKeyStore, WAMessage, WAMessageKey } from '../Types'
import { isHostedLidUser, isHostedPnUser, isJidNewsletter, jidDecode, jidEncode, jidNormalizedUser } from '../WABinary'
import { type StoredKeyStore, withAdditionalKeyTypes } from './additional-key-types'
import { toNumber } from './generics'
import type { ILogger } from './logger'
import { getMessageSecret, type MessageAddonParent, toMessageSecretBytes } from './message-addon'

/** Records written to the key store in one `set` call */
const WRITE_CHUNK_SIZE = 500

/** Secrets kept in memory so recent parents resolve without a key store read */
const RECENT_SECRETS_SIZE = 1024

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
const escapeIdPart = (part: string) =>
	part.replace(/[%_:/\\<>"|?*\u0000-\u001f]/g, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

/**
 * Key store id of the `message-secret` record for a message: chat, sender and
 * message id, joined with `_`. Chat and sender are user JIDs without device; for
 * messages we sent the sender is our own PN user. Lookups by the LID/PN alternate
 * of the chat or sender produce a different id, so callers try both forms.
 *
 * Returns undefined when the key is incomplete, or when it is ours and `meId` is not known.
 */
export const getMessageSecretKeyId = (key: WAMessageKey, meId: string | undefined): string | undefined => {
	if (!key.id || !key.remoteJid) return undefined
	const chat = toPlainJid(key.remoteJid)
	const senderJid = key.fromMe ? meId : key.participant || key.remoteJid
	const sender = senderJid ? toPlainJid(senderJid) : ''
	if (!chat || !sender) return undefined
	return [chat, sender, key.id].map(escapeIdPart).join('_')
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
 */
export class MessageSecretStore {
	private readonly recent = new LRUCache<string, MessageSecretRecord>({ max: RECENT_SECRETS_SIZE })
	private pending = new Map<string, MessageSecretRecord>()
	private flushScheduled = false
	/** runs the flush in the context the store was created in, so a write never joins a caller's transaction */
	private readonly runDetached = AsyncLocalStorage.snapshot()
	private readonly keys: StoredKeyStore

	constructor(
		keys: SignalKeyStore,
		private readonly getMeId: () => string | undefined,
		private readonly logger?: ILogger
	) {
		this.keys = withAdditionalKeyTypes(keys)
	}

	/** Store the secret of one message, if it carries one. Never throws */
	remember(key: WAMessageKey, message: proto.IMessage | null | undefined, timestampS?: number) {
		try {
			if (!key.remoteJid || isJidNewsletter(key.remoteJid)) return
			const secret = getMessageSecret(message)
			if (secret?.length !== 32) return
			const id = getMessageSecretKeyId(key, this.getMeId())
			if (!id) return

			const existing = this.recent.get(id)
			// the same message often passes twice: once when sent and again as our own upsert
			if (existing && Buffer.from(existing.secret).equals(secret)) return

			const record: MessageSecretRecord = { secret: Buffer.from(secret) }
			if (timestampS) record.timestampS = timestampS
			this.recent.set(id, record)
			this.pending.set(id, record)
			this.scheduleFlush()
		} catch (err) {
			this.logger?.warn({ err, key }, 'failed to queue message secret')
		}
	}

	/** Store the secrets of received or synced messages. Never throws */
	rememberMessages(messages: Iterable<WAMessage>) {
		for (const msg of messages) {
			const ts = msg.messageTimestamp ? toNumber(msg.messageTimestamp) : undefined
			this.remember(msg.key, msg.message, ts || undefined)
		}
	}

	/** The stored parent for a message key, from memory or the key store. Never throws */
	async get(key: WAMessageKey): Promise<MessageAddonParent | undefined> {
		try {
			const id = getMessageSecretKeyId(key, this.getMeId())
			if (!id) return undefined
			let record = this.recent.get(id)
			if (!record) {
				const { [id]: stored } = await this.keys.get('message-secret', [id])
				if (!stored) return undefined
				record = stored
				this.recent.set(id, stored)
			}

			const secret = toMessageSecretBytes(record.secret)
			return secret ? { messageSecret: secret, timestampS: record.timestampS } : undefined
		} catch (err) {
			this.logger?.warn({ err, key }, 'failed to read stored message secret')
			return undefined
		}
	}

	/** Write queued secrets to the key store now. Never throws */
	async flush() {
		while (this.pending.size) {
			const entries = [...this.pending]
			this.pending = new Map()
			for (let i = 0; i < entries.length; i += WRITE_CHUNK_SIZE) {
				const chunk = Object.fromEntries(entries.slice(i, i + WRITE_CHUNK_SIZE))
				try {
					await this.keys.set({ 'message-secret': chunk })
				} catch (err) {
					this.logger?.warn({ err, count: Object.keys(chunk).length }, 'failed to store message secrets')
				}
			}
		}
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
