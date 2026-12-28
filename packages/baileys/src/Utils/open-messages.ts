import { isBoom } from '@hapi/boom'
import type { SignalKeyStore } from '../Types'
import { DisconnectReason } from '../Types'
import type { BinaryNode } from '../WABinary'
import { getKeysUser, type KeysUser, ownsLogin } from './key-owner'

/*
 * A message can be read only once, as that uses up its key. When a socket is closed before it could give a message to the
 * app, the server sends the message again, and the next socket gets the text that the old one has read.
 */

/** A part of a message, and its text once it is read. That is before its key is saved as used, as a save can take long */
export type ReadText = { readonly content: Uint8Array; text?: Uint8Array }

type OpenMessage = {
	readonly user: KeysUser
	readonly id: string
	/** also what older sockets have read of it */
	texts?: ReadText[]
	/** Whether this socket gives the message to the app. No other one does then */
	isTaken?: boolean
	/** It was read, but the save of its key failed. The store can have saved it all the same, so the text is kept */
	isUnsure?: boolean
	/** resolves when nothing has to wait for this message any more */
	done: Promise<void>
	settle: () => void
}

/** The server sends a message again when the account is back, but never if it has got the receipt */
const MAX_UNREAD_MS = 60 * 60_000

const openMessages = new WeakMap<BinaryNode, OpenMessage>()
const readTexts = new WeakMap<Uint8Array, ReadText>()

const makeWait = () => {
	let settle!: () => void
	const done = new Promise<void>(resolve => (settle = resolve))
	return { done, settle }
}

/** Call it when a socket begins to read a message */
export const openMessage = (keys: SignalKeyStore, node: BinaryNode) => {
	const user = getKeysUser(keys)
	if (!user) return
	const { from, participant, recipient, id } = node.attrs
	const message = { user, id: [from, participant, recipient, id].join(), ...makeWait() }
	openMessages.set(node, message)
	const { done } = message
	user.messages.add(done)
	// The next socket must be waiting still, as this lets the message save keys. While this one waits for its own turn, the
	// message has used none, and the next one reads it instead
	const start = (): unknown => {
		if (user.handover) return user.handover.then(start)
		if (ownsLogin(user) && user.messages.has(done)) user.login.running.set(done, user)
	}

	start()
}

const isMine = ({ user, done }: OpenMessage) => ownsLogin(user) || user.login.running.has(done)

/**
 * Whether the server has to send the message to the next socket, so it must not get an answer. A message that an older
 * socket gave to the app is answered
 */
export const isLeftToNext = (node: BinaryNode) => {
	const message = openMessages.get(node)
	return !!message?.texts && !isMine(message)
}

/** Whether this socket gives the message to the app. Call it right before that. If not, the next socket does */
export const takeMessage = (node: BinaryNode) => {
	const message = openMessages.get(node)
	if (!message || message.isTaken) return true
	const { user, id, texts, done } = message
	const { running, unread } = user.login
	if (texts && (!isMine(message) || unread.get(id) !== texts)) return false
	message.isTaken = true
	if (texts && !message.isUnsure) unread.delete(id)
	// nobody else saves what comes with it
	if (isMine(message) && user.messages.has(done)) running.set(done, user)
	return true
}

const endWait = ({ user, done, settle }: OpenMessage) => {
	user.login.running.delete(done)
	user.messages.delete(done)
	settle()
}

/** This also keeps the login while the account has no socket */
const forgetLater = ({ user: { login }, id, texts }: OpenMessage) => {
	if (!texts || login.unread.get(id) !== texts) return
	const forget = () => login.unread.get(id) === texts && login.unread.delete(id)
	setTimeout(forget, MAX_UNREAD_MS).unref()
}

/** The next socket doesn't wait for this message any more, unless the app has it. It goes on */
export const leaveMessage = (node: BinaryNode) => {
	const message = openMessages.get(node)
	if (!message || message.isTaken || !message.user.messages.has(message.done)) return
	endWait(message)
	// it isn't closed if the save of its key never ends
	forgetLater(message)
	// the end of its own socket can still wait for it
	Object.assign(message, makeWait())
	message.user.messages.add(message.done)
}

/** Call it when nothing has to wait for this message any more, also when it goes on */
export const closeMessage = (node: BinaryNode) => {
	const message = openMessages.get(node)
	if (!message) return
	const { user } = message
	// a newer socket can still read what this one could not
	if (ownsLogin(user) && !message.isUnsure) takeMessage(node)
	else forgetLater(message)

	endWait(message)
}

/** Call it with the text of a part of a message before its key is saved as used */
export const keepText = (content: Uint8Array, text: Uint8Array) => {
	const part = readTexts.get(content)
	if (part) part.text = text
}

/** Reads a part of a message, or takes the text of an older socket if that has used up the key */
export const readText = async (node: BinaryNode, content: Uint8Array, read: () => Promise<Uint8Array>) => {
	const message = openMessages.get(node)
	if (!message) return read()
	const { unread } = message.user.login
	if (!message.texts) unread.set(message.id, (message.texts = unread.get(message.id) ?? []))
	const part: ReadText = { content }
	message.texts.push(part)
	readTexts.set(content, part)
	try {
		return (part.text = await read())
	} catch (error) {
		if (!isBoom(error, DisconnectReason.connectionClosed)) {
			// the store can have saved the key of an older socket as used although it reported an error
			const older = message.texts.find(other => other !== part && other.text && !Buffer.compare(other.content, content))
			if (older?.text) return older.text
		}

		if (part.text) message.isUnsure = true
		throw error
	}
}
