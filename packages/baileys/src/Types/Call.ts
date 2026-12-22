import type { BinaryNode } from '../WABinary'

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

export type WACallEvent = {
	chatId: string
	from: string
	callerPn?: string
	isGroup?: boolean
	groupJid?: string
	id: string
	date: Date
	isVideo?: boolean
	status: WACallUpdateType
	offline: boolean
	latencyMs?: number
}

/**
 * What a {@link CallStanzaHandler} decided about acknowledging a `<call>` stanza.
 *
 * - `'baileys'`: Baileys sends its usual generic `<ack>` once it has processed the stanza.
 * - `'handled'`: the handler sends its own (typed) ack, so Baileys sends none.
 */
export type CallStanzaAck = 'baileys' | 'handled'

export type CallStanzaDecision = { ack: CallStanzaAck }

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
