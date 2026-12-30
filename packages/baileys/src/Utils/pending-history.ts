import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import { PROCESSABLE_HISTORY_TYPES } from '../Defaults'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	MessageUpsertType,
	MinimalMessage,
	PendingHistoryMessage,
	SocketConfig,
	WAMessage
} from '../Types'
import { DisconnectReason } from '../Types'
import { jidNormalizedUser } from '../WABinary'
import { describeError } from './describe-error'
import { whenEventSent } from './due-events'
import { toNumber } from './generics'
import { getHistoryMsg } from './history'
import type { ILogger } from './logger'
import type { MessageSecretStore } from './message-secret-store'

/** Largest notification that is kept. Only one with the history inside gets near it, and creds are saved often. */
export const MAX_KEPT_NOTIFICATION_BYTES = 64 * 1024

/** How often a chunk is started, the first time included */
const MAX_STARTS = 3

const { HISTORY_SYNC_NOTIFICATION } = proto.Message.ProtocolMessage.Type

/** A history chunk that is being processed */
export type HistoryChunk = {
	/** An earlier login started it, so the app has its notification already. */
	isResumed: boolean
	/** Whether the app got a chunk of the first sync that `processedHistoryMessages` doesn't have yet. */
	hasReported: () => boolean
	/** Throws once a logout has begun. */
	assertActive: () => void
	/** Called right after the event of the chunk was emitted. */
	onReported: (isConversationSync: boolean) => void
	/** Called instead of processing the chunk when it was received before. */
	onDuplicate: () => void
	/** Called when processing failed. The next login starts it again. */
	onFailed: () => void
}

type PendingHistoryContext = {
	creds: AuthenticationCreds
	ev: BaileysEventEmitter
	logger: ILogger
	secrets: Pick<MessageSecretStore, 'flush' | 'whenSaved'>
	shouldSync: SocketConfig['shouldSyncHistoryMessage']
	isOwnJid: (jid: string) => boolean
	sendReceipt: (msg: MinimalMessage) => Promise<void>
	upsert: (msg: WAMessage, type: MessageUpsertType, chunk: HistoryChunk) => Promise<void>
}

/** Keeps the notification of every history chunk in the credentials until the app has the chunk and the phone knows. */
export class PendingHistory {
	/** the chunks this socket works on, by message ID. A logout ends all that belong to it, until the next login */
	private open: Set<string> | undefined = new Set()
	private isLoggedIn = false
	/** nothing that waited for this device is left, and `resume` has not run yet */
	private isCaughtUp = false
	private hasReported = false

	constructor(private readonly context: PendingHistoryContext) {}

	/** Asks the app about a new notification and keeps it. Gives `undefined` for any other message. */
	receive({ key, message, messageTimestamp }: WAMessage): boolean | undefined {
		const { creds, logger, shouldSync } = this.context
		const notification = key.fromMe && message ? getHistoryMsg(message) : undefined
		if (!notification) return
		try {
			const syncType = notification.syncType as proto.HistorySync.HistorySyncType
			if (!shouldSync(notification) || !PROCESSABLE_HISTORY_TYPES.includes(syncType)) return false
		} catch (err) {
			logger.error({ err, msgId: key.id }, 'shouldSyncHistoryMessage failed, the history is not processed')
			return false
		}

		const id = key.id!
		if (!this.open || this.open.has(id)) return true
		const bytes = proto.Message.HistorySyncNotification.encode(notification).finish()
		if (bytes.length > MAX_KEPT_NOTIFICATION_BYTES) return true
		const starts = (creds.pendingHistoryMessages?.find(entry => entry.key.id === id)?.starts ?? 0) + 1
		this.update(id, {
			key: { remoteJid: jidNormalizedUser(key.remoteJid!), fromMe: true, id },
			messageTimestamp: toNumber(messageTimestamp),
			notification: Buffer.from(bytes),
			starts
		})
		return true
	}

	/** Processes a chunk. It is finished in the background, as nothing else depends on that. */
	async process(msg: WAMessage, type: MessageUpsertType, isResumed = false) {
		const { open } = this
		if (!open) return
		const id = msg.key.id!
		const isOpen = open.has(id)
		let isReported = false
		const chunk: HistoryChunk = {
			isResumed,
			hasReported: () => this.hasReported,
			assertActive: () => {
				if (open !== this.open) throw new Boom('Logged out', { statusCode: DisconnectReason.loggedOut })
			},
			onReported: isConversationSync => {
				isReported = true
				this.hasReported ||= isConversationSync
				void this.finish(msg, open, isConversationSync)
			},
			onDuplicate: () => {
				// the first one finishes it, or did so already and the phone missed the receipt
				if (!isOpen) void this.finish(msg, open, false)
			},
			onFailed: () => {
				if (!isReported && !isOpen) open.delete(id)
			}
		}
		open.add(id)
		await this.context.upsert(msg, type, chunk)
	}

	/** Goes on after a login with what was left, one chunk at a time. */
	private async resume() {
		if (!this.isLoggedIn || !this.isCaughtUp) return
		this.isCaughtUp = false
		const { creds, isOwnJid, logger, secrets } = this.context
		const { open } = this
		// what the last connection could not save is not tried again by itself
		if (open?.size) void secrets.flush()
		for (const entry of [...(creds.pendingHistoryMessages ?? [])]) {
			if (!open || open !== this.open || !this.isLoggedIn) return
			const id = entry.key.id!
			// finished or started again meanwhile
			if (open.has(id) || !creds.pendingHistoryMessages?.includes(entry)) continue
			const { key, messageTimestamp, notification, starts } = entry
			try {
				if (!isOwnJid(key.remoteJid!)) throw new Error('it belongs to another account')
				// only the receipt for the phone is missing
				if (creds.processedHistoryMessages?.some(other => other.key.id === id)) {
					void this.finish(entry, open, false)
					continue
				}

				if (starts >= MAX_STARTS) throw new Error('it was started too often')
				const historySyncNotification = proto.Message.HistorySyncNotification.decode(notification)
				const message = { protocolMessage: { type: HISTORY_SYNC_NOTIFICATION, historySyncNotification } }
				const msg: WAMessage = { key: { ...key }, messageTimestamp, message }
				this.update(id, { ...entry, starts: starts + 1 })
				await this.process(msg, 'append', true).catch(err =>
					logger.error({ err: describeError(err), msgId: id }, 'failed to process a history chunk again')
				)
			} catch (err) {
				logger.warn({ err: describeError(err), msgId: id }, 'dropped a history notification')
				this.update(id)
			}
		}
	}

	onLogin() {
		this.isLoggedIn = true
		this.open ??= new Set()
		void this.resume()
	}

	/** Can come before `onLogin`. Earlier would be too early: what is sent again comes first. */
	onCaughtUp() {
		this.isCaughtUp = true
		void this.resume()
	}

	onConnectionEnd(isLogout: boolean) {
		this.isLoggedIn = this.isCaughtUp = false
		if (isLogout) this.stop()
	}

	/** A logout begins: nothing more goes to the app or into the credentials. */
	stop() {
		this.open = undefined
		this.hasReported = false
	}

	/** Confirms a chunk once the app has its event and its secrets are saved. Never throws. */
	private async finish(msg: MinimalMessage, open: Set<string>, isConversationSync: boolean) {
		const { creds, ev, logger, secrets, sendReceipt } = this.context
		const { key, messageTimestamp } = msg
		const id = key.id!
		await Promise.all([whenEventSent(ev), secrets.whenSaved()])
		if (open !== this.open) return
		const isConfirmed =
			this.isLoggedIn &&
			(await sendReceipt(msg).then(
				() => true,
				error => logger.error({ error, msgId: id }, 'failed to send history sync receipt')
			))
		if (open !== this.open) return
		open.delete(id)
		const processed = isConversationSync && {
			processedHistoryMessages: [...(creds.processedHistoryMessages || []), { key, messageTimestamp }]
		}
		// without a receipt the entry stays, and the next login sends it
		if (isConfirmed) this.update(id, undefined, processed)
		else if (processed) this.emit(processed)
	}

	/** Replaces or removes the entry of a chunk. Reads and changes the list at once, so chunks can't undo each other. */
	private update(id: string, entry?: PendingHistoryMessage, processed?: Partial<AuthenticationCreds> | false) {
		const { pendingHistoryMessages: old = [] } = this.context.creds
		const list = old.filter(other => other.key.id !== id)
		if (entry) list.push(entry)
		const isChanged = !!entry || list.length !== old.length
		if (isChanged || processed) this.emit({ ...processed, ...(isChanged && { pendingHistoryMessages: list }) })
	}

	private emit(update: Partial<AuthenticationCreds>) {
		try {
			this.context.ev.emit('creds.update', update)
		} catch (err) {
			this.context.logger.error({ err }, 'a listener failed on the credentials')
		}
	}
}
