import type { BinaryNode } from '../WABinary'

/**
 * What happened to a call. A call starts with `'offer'` and ends with `'accept'`, `'reject'`, `'timeout'` or
 * `'terminate'`. The rest are steps in between.
 */
export type WACallUpdateType =
	| 'offer'
	| 'ringing'
	| 'preaccept'
	| 'transport'
	| 'relaylatency'
	| 'timeout'
	| 'reject'
	| 'accept'
	| 'terminate'

/** A change to a call, from the `call` event. */
export type WACallEvent = {
	/** Where the call comes from: a person or a group. */
	chatId: string
	/** The JID of the caller. Pass it to `rejectCall()`. */
	from: string
	/** The caller's phone number JID, if it is known. */
	callerPn?: string
	/** Whether it is a group call. */
	isGroup?: boolean
	/** The group that is called. */
	groupJid?: string
	/** The call's ID. Pass it to `rejectCall()`. */
	id: string
	/** When it happened. */
	date: Date
	/** Whether it is a video call. */
	isVideo?: boolean
	/** What happened. */
	status: WACallUpdateType
	/** Whether it happened while this device was offline. */
	offline: boolean
	/** The delay to WhatsApp's call server, in milliseconds. Only with `'relaylatency'`. */
	latencyMs?: number
}

/**
 * What a {@link CallStanzaHandler} decided about acknowledging a `<call>` stanza.
 *
 * - `'baileys'`: Baileys sends its usual generic `<ack>` once it has processed the stanza.
 * - `'handled'`: the handler sends its own (typed) ack, so Baileys sends none.
 */
export type CallStanzaAck = 'baileys' | 'handled'

/** What a {@link CallStanzaHandler} returns. */
export type CallStanzaDecision = {
	/** Who acknowledges the stanza. */
	ack: CallStanzaAck
}

/**
 * Sees every `<call>` stanza Baileys processes, before Baileys parses it, and may take over its ack.
 * Register one with `sock.setCallStanzaHandler(handler)`.
 *
 * The handler is called synchronously, in the order stanzas arrive (live and offline), before Baileys
 * starts its own processing. Baileys does not wait for it: it still parses the stanza and emits its
 * `call` event as before. Before acking, Baileys waits for the returned promise:
 *
 * - `{ ack: 'handled' }`: Baileys sends no ack for the stanza; the handler must send one.
 * - `{ ack: 'baileys' }`, `undefined`, a throw or a rejection: Baileys sends its generic ack, as it
 *   does without a handler.
 *
 * The returned promise must settle, since the server holds back later stanzas until the ack.
 * Stanzas from JIDs that `shouldIgnoreJid` drops are acked without reaching the handler.
 */
export type CallStanzaHandler = (
	node: BinaryNode
) => CallStanzaDecision | undefined | void | Promise<CallStanzaDecision | undefined | void>
