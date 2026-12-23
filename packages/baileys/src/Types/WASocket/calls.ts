import type { CallStanzaHandler } from '../Call'

/**
 * Call links and incoming calls. Making and answering calls needs the `baileys-voip` package.
 *
 * @see https://baileys.wiki/advanced/calls
 */
export interface WASocketCalls {
	/**
	 * Creates a link anyone can open to join a call.
	 *
	 * @param type - the kind of call
	 * @param event - when the call starts, in Unix seconds, for a planned call
	 * @param timeoutMs - how long to wait for the answer
	 * @returns the link's token, or `undefined` if WhatsApp didn't make one. Put it after `CALL_VIDEO_PREFIX` or
	 * `CALL_AUDIO_PREFIX`
	 *
	 * @example
	 * ```ts
	 * const token = await sock.createCallLink('video')
	 * const link = `${CALL_VIDEO_PREFIX}${token}`
	 * ```
	 */
	createCallLink: (
		type: 'audio' | 'video',
		event?: { startTime: number },
		timeoutMs?: number
	) => Promise<string | undefined>

	/**
	 * Declines an incoming call.
	 *
	 * @param callId - the `id` from the `call` event
	 * @param callFrom - the `from` from the `call` event
	 *
	 * @example
	 * ```ts
	 * sock.ev.on('call', async calls => {
	 * 	for (const { id, from, status } of calls) {
	 * 		if (status === 'offer') await sock.rejectCall(id, from)
	 * 	}
	 * })
	 * ```
	 */
	rejectCall: (callId: string, callFrom: string) => Promise<void>

	/**
	 * Lets a calling plugin such as `baileys-voip` see every call stanza first, and answer it itself.
	 * There is one handler at a time.
	 *
	 * @param handler - the handler, or `undefined` to remove it
	 */
	setCallStanzaHandler: (handler: CallStanzaHandler | undefined) => void
}
