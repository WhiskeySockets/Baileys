import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'
import { createInflate, inflate } from 'zlib'
import { STATUS_EXPIRY_SECONDS } from '../Defaults'
import type { Chat, Contact, LIDMapping, WAMessage } from '../Types'
import { WAMessageStubType } from '../Types'
import {
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	STORIES_JID
} from '../WABinary'
import { getKeyAuthor, toNumber, unixTimestampSeconds } from './generics'
import { isGroupStatusAddon } from './group-status'
import { mergeLIDCountryCodes } from './history-country-codes'
import type { ILogger } from './logger.js'
import { getContentType, normalizeMessageContent, updateMessageWithEventResponse } from './messages'
import { downloadContentFromMessage } from './messages-media'

const inflatePromise = promisify(inflate)

/** Largest part of the history that is unpacked, so a small file cannot fill the memory. Real parts are far smaller. */
export const HISTORY_MAX_INFLATED_BYTES = 256 * 1024 * 1024

const tooLarge = () => new Boom('history sync inflates beyond the size limit', { statusCode: 413 })

const inflateInline = (payload: Uint8Array, maxOutputLength: number) =>
	inflatePromise(payload, { maxOutputLength }).catch(err => {
		throw err?.code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : err
	})

/**
 * Newer WhatsApp clients attach poll votes and event responses in `WebMessageInfo.messageAddOns`
 * instead of the legacy `pollUpdates` / `eventResponses` fields
 * (WAWebPollsParseWebMsgInfoPollUpdates, WAWebEventsParseWebMsgInfoEventResponse).
 * Applied oldest first, so each person ends up with only their latest vote or response.
 */
const hydrateLegacyAddOns = (message: WAMessage) => {
	if (!message.messageAddOns?.length) {
		return
	}

	const sentAt = (addOn: proto.IMessageAddOn) =>
		toNumber(
			addOn.senderTimestampMs ?? addOn.legacyMessage?.eventResponseMessage?.timestampMs ?? addOn.serverTimestampMs
		)
	const addOns = [...message.messageAddOns].sort((a, b) => sentAt(a) - sentAt(b))

	if (!message.pollUpdates?.length) {
		// a withdrawn (empty) vote stays, so an older vote that arrives later can't bring it back
		const votes = new Map<string, proto.IPollUpdate>()
		for (const addOn of addOns) {
			if (
				addOn.messageAddOnType !== proto.MessageAddOn.MessageAddOnType.POLL_UPDATE ||
				!addOn.messageAddOnKey ||
				!addOn.legacyMessage?.pollVote
			) {
				continue
			}

			votes.set(getKeyAuthor(addOn.messageAddOnKey), {
				pollUpdateMessageKey: addOn.messageAddOnKey,
				vote: addOn.legacyMessage.pollVote,
				senderTimestampMs: addOn.senderTimestampMs,
				serverTimestampMs: addOn.serverTimestampMs,
				...(addOn.status !== null && addOn.status !== undefined
					? { unread: addOn.status !== proto.WebMessageInfo.Status.READ }
					: {}),
				...(addOn.messageAddOn?.pollUpdateMessage?.metadata
					? { metadata: addOn.messageAddOn.pollUpdateMessage.metadata }
					: {})
			})
		}

		if (votes.size) {
			message.pollUpdates = [...votes.values()]
		}
	}

	if (!message.eventResponses?.length) {
		const responses: Pick<WAMessage, 'eventResponses'> = {}
		for (const addOn of addOns) {
			if (
				addOn.messageAddOnType !== proto.MessageAddOn.MessageAddOnType.EVENT_RESPONSE ||
				!addOn.messageAddOnKey ||
				!addOn.legacyMessage?.eventResponseMessage
			) {
				continue
			}

			const { eventResponseMessage } = addOn.legacyMessage
			updateMessageWithEventResponse(responses, {
				eventResponseMessageKey: addOn.messageAddOnKey,
				timestampMs: addOn.serverTimestampMs,
				// live responses are ordered by the sender's clock, so keep it next to the server time
				eventResponseMessage: addOn.senderTimestampMs
					? { ...eventResponseMessage, timestampMs: addOn.senderTimestampMs }
					: eventResponseMessage,
				unread: addOn.status !== proto.WebMessageInfo.Status.READ
			})
		}

		if (responses.eventResponses?.length) {
			message.eventResponses = responses.eventResponses
		}
	}
}

const extractPnFromMessages = (messages: proto.IHistorySyncMsg[]): string | undefined => {
	for (const msgItem of messages) {
		const message = msgItem.message
		// Only extract from outgoing messages (fromMe: true) in 1:1 chats
		// because userReceipt.userJid is the recipient's JID
		if (!message?.key?.fromMe || !message.userReceipt?.length) {
			continue
		}

		const userJid = message.userReceipt[0]?.userJid
		if (userJid && (isPnUser(userJid) || isHostedPnUser(userJid))) {
			return userJid
		}
	}

	return undefined
}

/**
 * Downloads a part of the chat history.
 *
 * @param msg - the notification from the phone
 * @param options - options for the download
 * @param host - the server to download from, `sock.getMediaHost()`
 * @param maxInflatedBytes - the most bytes to unpack, {@link HISTORY_MAX_INFLATED_BYTES} by default
 * @returns the history, decrypted and decoded
 * @throws `Boom` 413 if the part unpacks beyond the limit
 */
export const downloadHistory = async (
	msg: proto.Message.IHistorySyncNotification,
	options: RequestInit,
	host?: string,
	maxInflatedBytes = HISTORY_MAX_INFLATED_BYTES
) => {
	const stream = await downloadContentFromMessage(msg, 'md-msg-hist', { options, host })
	// Pipe decrypted stream directly through zlib inflate
	// This avoids allocating an intermediate buffer for the compressed data
	const inflater = createInflate()
	const chunks: Buffer[] = []
	let size = 0
	inflater.on('data', (chunk: Buffer) => {
		size += chunk.length
		if (size > maxInflatedBytes) inflater.destroy(tooLarge())
		else chunks.push(chunk)
	})
	await pipeline(stream, inflater)

	const buffer = Buffer.concat(chunks)
	const syncData = proto.HistorySync.decode(buffer)
	return syncData
}

const personalStatuses = (posts: proto.IWebMessageInfo[]) => {
	const cutoff = unixTimestampSeconds() - STATUS_EXPIRY_SECONDS
	const unique = new Map<string, WAMessage>()
	for (const post of posts) {
		const { key, participant } = post
		const timestamp = toNumber(post.messageTimestamp)
		if (
			!key?.id ||
			!Number.isFinite(timestamp) ||
			timestamp <= cutoff ||
			jidDecode(participant ?? undefined)?.user === '0'
		)
			continue
		const author = jidNormalizedUser(participant ?? undefined)
		if (!key.fromMe && (!jidDecode(author)?.user || !(isLidUser(author) || isPnUser(author)))) continue

		const content = normalizeMessageContent(post.message)
		if (!post.message || !content || !getContentType(content) || isGroupStatusAddon(post.message)) continue
		const groupStatus = Object.values(content).some(value => {
			const context: proto.IContextInfo | undefined = value?.contextInfo
			return (
				context?.isGroupStatus ||
				context?.statusAttributions?.some(entry => entry.type === proto.StatusAttribution.Type.GROUP_STATUS)
			)
		})
		if (groupStatus) continue

		unique.set(`${key.fromMe ? 'me' : author}:${key.id}`, {
			...post,
			statusKind: 'personal',
			key: { ...key, remoteJid: STORIES_JID, participant: author || undefined },
			userReceipt: key.fromMe ? post.userReceipt?.filter(receipt => toNumber(receipt.readTimestamp) > 0) : undefined,
			...(post.ignore ? { status: proto.WebMessageInfo.Status.READ } : {})
		})
	}

	return [...unique.values()].sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp))
}

/**
 * Sorts a part of the chat history into chats, contacts and messages.
 *
 * @param item - the history
 * @param logger - gets the progress
 * @returns what `messaging-history.set` emits
 */
export const processHistoryMessage = (item: proto.IHistorySync, logger?: ILogger) => {
	const messages: WAMessage[] = []
	const contacts: Contact[] = []
	const chats: Chat[] = []
	const lidPnMappings: LIDMapping[] = []
	const lidCountryCodes = mergeLIDCountryCodes(item.accounts ?? [])
	let statuses: WAMessage[] | undefined

	logger?.trace({ progress: item.progress }, 'processing history of type ' + item.syncType?.toString())

	// Extract LID-PN mappings for all sync types
	for (const m of item.phoneNumberToLidMappings || []) {
		if (m.lidJid && m.pnJid) {
			lidPnMappings.push({ lid: m.lidJid, pn: m.pnJid })
		}
	}

	switch (item.syncType) {
		case proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3:
			if (item.statusV3Messages?.length) statuses = personalStatuses(item.statusV3Messages)
			break
		case proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP:
		case proto.HistorySync.HistorySyncType.RECENT:
		case proto.HistorySync.HistorySyncType.FULL:
		case proto.HistorySync.HistorySyncType.ON_DEMAND:
		case proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND:
			for (const chat of (item.conversations || []) as Chat[]) {
				contacts.push({
					id: chat.id!,
					name: chat.displayName || chat.name || chat.username || undefined,
					username: chat.username || undefined,
					lid: chat.lidJid || chat.accountLid || undefined,
					phoneNumber: chat.pnJid || undefined
				})

				const chatId = chat.id!
				const isLid = isLidUser(chatId) || isHostedLidUser(chatId)
				const isPn = isPnUser(chatId) || isHostedPnUser(chatId)
				if (isLid && chat.pnJid) {
					lidPnMappings.push({ lid: chatId, pn: chat.pnJid })
				} else if (isPn && chat.lidJid) {
					lidPnMappings.push({ lid: chat.lidJid, pn: chatId })
				} else if (isLid && !chat.pnJid) {
					// Fallback: extract PN from userReceipt in messages when pnJid is missing
					const pnFromReceipt = extractPnFromMessages(chat.messages || [])
					if (pnFromReceipt) {
						lidPnMappings.push({ lid: chatId, pn: pnFromReceipt })
					}
				}

				const msgs = chat.messages || []
				delete chat.messages

				for (const item of msgs) {
					const message = item.message! as WAMessage
					hydrateLegacyAddOns(message)
					messages.push(message)

					if (!chat.messages?.length) {
						// keep only the most recent message in the chat array
						chat.messages = [{ message }]
					}

					if (!message.key.fromMe && !chat.lastMessageRecvTimestamp) {
						chat.lastMessageRecvTimestamp = toNumber(message.messageTimestamp)
					}

					if (
						(message.messageStubType === WAMessageStubType.BIZ_PRIVACY_MODE_TO_BSP ||
							message.messageStubType === WAMessageStubType.BIZ_PRIVACY_MODE_TO_FB) &&
						message.messageStubParameters?.[0]
					) {
						contacts.push({
							id: message.key.participant || message.key.remoteJid!,
							verifiedName: message.messageStubParameters?.[0]
						})
					}
				}

				chats.push(chat)
			}

			break
		case proto.HistorySync.HistorySyncType.PUSH_NAME:
			for (const c of item.pushnames!) {
				contacts.push({ id: c.id!, notify: c.pushname! })
			}

			break
	}

	return {
		chats,
		contacts,
		messages,
		...(statuses?.length ? { statuses } : {}),
		lidPnMappings,
		...(lidCountryCodes && { lidCountryCodes: [...lidCountryCodes.values()] }),
		pastParticipants: item.pastParticipants,
		syncType: item.syncType,
		progress: item.progress
	}
}

/**
 * Downloads a part of the chat history, unless the notification already has it, and sorts it into chats, contacts
 * and messages.
 *
 * @param msg - the notification from the phone
 * @param options - options for the download
 * @param logger - gets the progress
 * @param host - the server to download from, `sock.getMediaHost()`
 * @param maxInflatedBytes - the most bytes to unpack, {@link HISTORY_MAX_INFLATED_BYTES} by default
 * @returns what `messaging-history.set` emits
 * @throws `Boom` 413 if the part unpacks beyond the limit
 */
export const downloadAndProcessHistorySyncNotification = async (
	msg: proto.Message.IHistorySyncNotification,
	options: RequestInit,
	logger?: ILogger,
	host?: string,
	maxInflatedBytes = HISTORY_MAX_INFLATED_BYTES
) => {
	const { data } = await readHistoryWithSalt(msg, options, logger, host, maxInflatedBytes)
	return data
}

export const readHistoryWithSalt = async (
	msg: proto.Message.IHistorySyncNotification,
	options: RequestInit,
	logger?: ILogger,
	host?: string,
	maxInflatedBytes = HISTORY_MAX_INFLATED_BYTES
) => {
	let historyMsg: proto.HistorySync
	if (msg.initialHistBootstrapInlinePayload) {
		historyMsg = proto.HistorySync.decode(await inflateInline(msg.initialHistBootstrapInlinePayload, maxInflatedBytes))
	} else {
		historyMsg = await downloadHistory(msg, options, host, maxInflatedBytes)
	}

	return { data: processHistoryMessage(historyMsg, logger), nctSalt: historyMsg.nctSalt }
}

/**
 * Finds the notification of chat history in a message.
 *
 * @param message - the content
 * @returns the notification, or `undefined` if there is none
 */
export const getHistoryMsg = (message: proto.IMessage) => {
	const normalizedContent = !!message ? normalizeMessageContent(message) : undefined
	const anyHistoryMsg = normalizedContent?.protocolMessage?.historySyncNotification!

	return anyHistoryMsg
}
