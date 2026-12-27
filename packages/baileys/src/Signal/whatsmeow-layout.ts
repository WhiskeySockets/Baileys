import { proto } from 'protococktail'
import type { WhatsmeowLayout } from '../Types'
import { bytesField, readFields, varintField } from '../Utils/proto-wire'

/** Lists a device that has, or is about to get, records under its phone number. */
export const listDevice = (layout: WhatsmeowLayout, type: keyof WhatsmeowLayout, pn: string, device: string) => {
	if (type === 'senderKeys') {
		layout.senderKeys.add(`${pn}.${device}`)
		return
	}

	const devices = layout.sessions.get(pn)
	if (devices) devices.add(device)
	else layout.sessions.set(pn, new Set([device]))
}

/** How many keys of one sender the core keeps, and whatsmeow too. */
const MAX_SENDER_KEY_STATES = 5

type SenderKeyState = {
	id: number
	signingKey: Buffer
	/** The number of the next message. */
	iteration: number
	/** The numbers of earlier messages that can still be read. */
	open: Set<number>
	bytes: Uint8Array
}

const readState = (bytes: Uint8Array): SenderKeyState => {
	const { senderKeyId, senderChainKey, senderSigningKey, senderMessageKeys } =
		proto.SenderKeyStateStructure.decode(bytes)
	const signingKey = Buffer.from(senderSigningKey?.public ?? [])
	return {
		id: senderKeyId ?? 0,
		// with or without its type
		signingKey: signingKey.length === 33 ? signingKey.subarray(1) : signingKey,
		iteration: senderChainKey?.iteration ?? 0,
		open: new Set(senderMessageKeys.map(({ iteration }) => iteration ?? 0)),
		bytes
	}
}

/** The states of a record, newest first. Of two with one ID, both libraries only use the first. */
const readStates = (record: Uint8Array) => {
	const states = new Map<number, SenderKeyState>()
	for (const { field, value } of readFields(record)) {
		if (field !== 1 || typeof value === 'number') continue
		const state = readState(value)
		if (!states.has(state.id)) states.set(state.id, state)
	}

	return [...states.values()]
}

/**
 * One key that went on in two places. A message that one of them has read must not be read again, so what counts is the
 * one that got further, and of its earlier messages those that the other one hasn't read either.
 */
const mergeStates = (a: SenderKeyState, b: SenderKeyState): SenderKeyState => {
	const [further, other] = b.iteration > a.iteration ? [b, a] : [a, b]
	const isOpen = (iteration: number) => iteration >= other.iteration || other.open.has(iteration)
	const fields = [...readFields(further.bytes)].filter(
		({ field, value }) =>
			field !== 4 ||
			typeof value === 'number' ||
			isOpen(proto.SenderKeyStateStructure.SenderMessageKey.decode(value).iteration ?? 0)
	)
	const bytes = fields.map(({ field, value }) =>
		typeof value === 'number' ? varintField(field, value) : bytesField(field, value)
	)
	return {
		...further,
		open: new Set([...further.open].filter(isOpen)),
		bytes: Buffer.concat(bytes)
	}
}

/**
 * Two records of one sender as one, in the core's own format, as each can have keys that the other lacks. Nothing says
 * which of the two is newer. So they take turns, and if there are too many keys, the oldest of both go.
 */
export const mergeSenderKeys = (record: Uint8Array, other: Uint8Array): Uint8Array => {
	const [states, others] = [readStates(record), readStates(other)]
	const merged = new Map<number, SenderKeyState>()
	for (let i = 0; i < Math.max(states.length, others.length); i++) {
		for (const state of [states[i], others[i]]) {
			if (!state) continue
			const known = merged.get(state.id)
			if (!known) merged.set(state.id, state)
			// two keys that got the same random ID: a record can only have one of them
			else if (known.signingKey.equals(state.signingKey)) merged.set(state.id, mergeStates(known, state))
		}
	}

	return Buffer.concat([...merged.values()].slice(0, MAX_SENDER_KEY_STATES).map(({ bytes }) => bytesField(1, bytes)))
}
