import { EventEmitter, once } from 'node:events'
import type { WASocket } from 'baileys'
import { type CallStanzaAck, createVoipHost, tapCallStanzas, type VoiceChatStage, voiceChatOffer } from './baileys-host.js'
import { Call, type CallKind, CallStatus } from './call.js'
import type { RelayDialer, VoipHost } from './host.js'
import { createNodeDatachannelDialer } from './relay/node.js'
import { forwardEngineLogs, loadEngine, type VoipEngine, type WasmCall } from './wasm.js'
import type {
	CallLink,
	CallLinkPreview,
	CallMedia,
	GroupCallParticipant,
	GroupCallRoster,
	WireAction,
	WireCall,
	WireIngested,
	WireNotice
} from './wire.js'

export interface CallMediaOptions {
	/** Send and receive video from the start. Defaults to false. */
	video?: boolean
	/** Frame rate of the video you send. Defaults to 15. */
	fps?: number
}

export interface GroupCallOptions extends CallMediaOptions {
	/**
	 * With an array of targets: bind the call to this WhatsApp group (`...@g.us`), ringing only
	 * `targets`. To ring every member, pass the group jid itself as the target instead.
	 */
	group?: string
}

export interface JoinCallLinkOptions extends CallMediaOptions {
	/**
	 * The link's media, when `link` is a bare token. A URL says it itself. Defaults to `video` when
	 * `video` is set, otherwise `audio`.
	 */
	media?: CallMedia
}

export interface VoiceChatRingOptions {
	/** How long to wait for someone to ring you from the voice chat. Defaults to 60 seconds. */
	timeoutMs?: number
	/** Stops waiting when aborted; the promise rejects with the signal's reason. */
	signal?: AbortSignal
}

export interface StartVoiceChatOptions {
	/**
	 * Waits for someone to join: resolves once the call is `Active`, and hangs up and rejects when
	 * nobody joined within this many milliseconds. Without `timeoutMs` or `signal` it resolves in
	 * `Offering`, as soon as the offer is sent.
	 */
	timeoutMs?: number
	/** Hangs up and rejects with the signal's reason when aborted before anyone joined. */
	signal?: AbortSignal
}

/** A voice chat that is open in one of your groups. */
export interface VoiceChat {
	callId: string
	/** Who started it. */
	creator: string
	from: string
	groupJid: string | undefined
	/** Who was in it when it was announced. */
	participants: GroupCallParticipant[]
}

/** Why a call stopped ringing here without being answered. */
export type MissedCallReason = 'offline' | 'remote' | 'unknown' | (string & {})

export interface MissedCallInfo {
	from: string
	/** Seconds since the epoch, when WhatsApp sent one. */
	timestamp?: number
}

/** A call ringing on this device. Answer it with `accept()` or decline it with `reject()`. */
export class IncomingCall {
	/** @internal */
	constructor(
		private readonly manager: CallManager,
		private readonly wire: WireCall,
		/** True when this rings you into a voice chat. `accept()` joins it. */
		readonly isVoiceChat = false
	) {}

	get id(): string {
		return this.wire.action.call_id
	}

	/** The caller's device jid (for a group invitation, the inviting device). */
	get from(): string {
		return this.wire.from
	}

	/** The caller's user jid (LID or PN); for a group call, who started it. */
	get caller(): string {
		return this.wire.action.call_creator
	}

	/** The caller's phone number jid, when WhatsApp shared it. */
	get callerPn(): string | undefined {
		return this.wire.action.caller_pn
	}

	/** The caller's push name, when present. */
	get name(): string | undefined {
		return this.wire.notify
	}

	/** True for a video call. Answer with `accept({ video: true })` to send video back. */
	get isVideo(): boolean {
		return this.wire.action.is_video ?? false
	}

	/** True for a group call or an invitation into one. */
	get isGroup(): boolean {
		return !!(this.wire.action.is_group || this.wire.action.group_jid || this.wire.group)
	}

	/** The WhatsApp group the call belongs to, if any. */
	get groupJid(): string | undefined {
		return this.wire.action.group_jid ?? this.wire.group?.groupJid
	}

	/** Who is in the group call already, from the roster the offer carried. */
	get participants(): GroupCallParticipant[] {
		return this.wire.group?.participants ?? []
	}

	/**
	 * Answers and resolves with the call, in `Connecting` and then `Active`. With `video` a video
	 * call is answered with video; it fails for a voice call.
	 */
	accept(options: CallMediaOptions = {}): Promise<Call> {
		return this.manager.accept(this, options)
	}

	/** Declines the call on every device. */
	reject(): Promise<void> {
		return this.manager.reject(this.id, this.from, this.caller)
	}
}

/** A group call started in a group you are in. It does not ring; join from your phone. */
export interface GroupCallNotice {
	callId: string
	creator: string
	from: string
	isVideo: boolean
	isGroup: boolean
}

export interface CallManagerOptions {
	/**
	 * Opens the link to WhatsApp's media relay. Defaults to node-datachannel (install it with
	 * `npm i node-datachannel`); in a browser pass `createBrowserDatachannelDialer()`.
	 */
	dialRelay?: RelayDialer
}

/**
 * `https://call.whatsapp.com/<voice|video>/<token>` -> media. Also takes regional
 * `call.<region>.whatsapp.com` hosts, `web.whatsapp.com/call/...`, and the older `audio` segment,
 * matching what whatsapp-rust and WA Web parse.
 */
function linkMedia(link: string): CallMedia | undefined {
	const match =
		/^https:\/\/(?:call(?:\.[a-z0-9.-]+)?\.whatsapp\.com|web\.whatsapp\.com\/call)\/(voice|audio|video)\//i.exec(
			link.trim()
		)
	if (!match) return undefined
	return match[1]!.toLowerCase() === 'video' ? 'video' : 'audio'
}

/**
 * Calls on one Baileys socket.
 *
 * Events:
 * - `incoming(call: IncomingCall)` for each call ringing on this device, 1:1 or group
 * - `missed(callId, reason, info)` when one stopped ringing unanswered, or was offered while
 *   this device was offline (`reason` is `offline`, `remote`, or the peer's terminate reason)
 * - `endedElsewhere(callId, outcome, info)` when another of your devices answered (`accepted`)
 *   or declined (`rejected`) it
 * - `groupCallNotice(notice: GroupCallNotice)` when a group call started in one of your groups
 * - `voiceChat(chat: VoiceChat)` when a voice chat is open in one of your groups. It cannot be
 *   joined from this; being rung from inside the chat emits `incoming` with `isVoiceChat`
 * - `error(error)`
 */
export class CallManager extends EventEmitter {
	private engine: VoipEngine | undefined
	private readonly calls = new Map<string, Call>()
	private readonly pending = new Map<string, IncomingCall>()
	/** Ringing calls an `accept()` is in flight for. */
	private readonly accepting = new Set<string>()
	/** Voice chats announced to the group that have not rung this device. */
	private readonly waves = new Set<string>()
	/** Cancels the `acceptVoiceChatRing()` calls still waiting to be rung. */
	private readonly joining = new Set<(error: unknown) => void>()
	/** Groups a voice chat is being started in: their offers go out marked lightweight. */
	private readonly starting = new Set<string>()
	/** The voice chat this device is in, by group jid. */
	private readonly chats = new Map<string, Call>()
	private destroyed = false
	private readonly untap: () => void
	private readonly onConnection: (update: { connection?: string }) => void
	private readonly onCallEvent: (events: { id: string; status: string }[]) => void
	private queue: Promise<unknown> = Promise.resolve()
	private readonly ready: Promise<VoipEngine>

	/**
	 * @internal Use `createCallManager`. `createEngine` replaces the WASM engine in tests.
	 */
	constructor(
		private readonly sock: WASocket,
		options: CallManagerOptions = {},
		createEngine?: (host: VoipHost) => VoipEngine
	) {
		super()
		const host = createVoipHost(sock, options.dialRelay ?? createNodeDatachannelDialer(), node => {
			const offer = Array.isArray(node.content) ? node.content.find(child => child.tag === 'offer') : undefined
			const group = offer?.attrs['group-jid']
			if (offer && group && this.starting.has(group)) offer.attrs.lightweight = '1'
		})
		const engine = createEngine
			? Promise.resolve().then(() => createEngine(host))
			: loadEngine().then(wasm => {
					forwardEngineLogs(wasm, sock.logger)
					return new wasm.VoipEngine(host)
				})
		this.ready = engine.then(created => (this.engine = created))
		this.ready.catch(error => this.reportError(error))
		// Stanzas are ingested one at a time and in order, like the native client does. The engine's
		// decision on who acks each stanza goes back to Baileys.
		this.untap = tapCallStanzas(sock, (stanza, node) => {
			const voiceChat = voiceChatOffer(node)
			const decision = this.queue.then(
				() => this.ingest(stanza, voiceChat),
				() => this.ingest(stanza, voiceChat)
			)
			// A failure is reported, falls back to Baileys' ack and never blocks the stanzas after it.
			const settled = decision.catch(error => {
				this.reportError(error)
				return 'baileys' as const
			})
			this.queue = settled
			return settled
		})
		this.onConnection = update => {
			if (update.connection !== 'close') return
			for (const call of this.calls.values()) call.connectionLost()
			this.pending.clear()
			this.waves.clear()
			for (const cancel of this.joining) cancel(new Error('Connection closed'))
			this.engine?.disconnect()
		}

		this.onCallEvent = events => {
			for (const event of events) {
				if (event.status === 'ringing') this.calls.get(event.id)?.ringing()
			}
		}

		sock.ev.on('connection.update', this.onConnection)
		sock.ev.on('call', this.onCallEvent)
	}

	/** Calls currently set up or in progress, by call id. */
	get active(): ReadonlyMap<string, Call> {
		return this.calls
	}

	/** Calls ringing on this device, by call id. */
	get ringing(): ReadonlyMap<string, IncomingCall> {
		return this.pending
	}

	get(callId: string): Call | undefined {
		return this.calls.get(callId)
	}

	/**
	 * Calls `jid` (a PN or LID user jid). Resolves once the offer was sent, with the call in
	 * `Offering`; wait for `Active` with `entersState(call, CallStatus.Active, 30_000)`.
	 */
	async place(jid: string, options: CallMediaOptions = {}): Promise<Call> {
		const engine = await this.ready
		return this.track(engine.call(jid, !!options.video, options.fps), 'outgoing', 'direct', options)
	}

	/**
	 * Starts a group call. `targets` is either a list of user jids (two or more, or one with
	 * `options.group`) or a group jid (`...@g.us`), which rings every member of that group.
	 */
	async placeGroupCall(targets: string[] | string, options: GroupCallOptions = {}): Promise<Call> {
		const engine = await this.ready
		const video = !!options.video
		const placing =
			typeof targets === 'string'
				? engine.groupCallById(targets, video, options.fps)
				: engine.groupCall(targets, options.group, video, options.fps)
		return this.track(placing, 'outgoing', 'group', options)
	}

	/**
	 * Joins a call link (`https://call.whatsapp.com/<media>/<token>` or the bare token). Resolves
	 * once WhatsApp accepted the join, in `Waiting` while an admin has to admit you, then `Active`.
	 */
	async joinCallLink(link: string, options: JoinCallLinkOptions = {}): Promise<Call> {
		const engine = await this.ready
		const media = linkMedia(link) ?? options.media ?? (options.video ? 'video' : 'audio')
		return this.track(engine.callLink(link, media, !!options.video, options.fps), 'outgoing', 'group', options)
	}

	/** Creates a reusable call link. */
	async createCallLink(media: CallMedia = 'audio'): Promise<CallLink> {
		const engine = await this.ready
		return (await engine.createCallLink(media)) as CallLink
	}

	/** Looks a call link up without joining it: who made it and whether it has a waiting room. */
	async previewCallLink(link: string, media?: CallMedia): Promise<CallLinkPreview> {
		const engine = await this.ready
		return (await engine.previewCallLink(link, linkMedia(link) ?? media ?? 'audio')) as CallLinkPreview
	}

	/**
	 * Starts a voice chat in a group: a lightweight group call that shows as a banner members tap to
	 * join, without ringing them. `targets` are the member jids offered the call, never your own.
	 * WhatsApp rejects this with error 412 in large groups.
	 *
	 * Resolves with the call in `Offering` once the offer is sent. With `options.timeoutMs` or
	 * `options.signal` it instead waits for a target to join, and hangs up when that does not happen.
	 */
	async startVoiceChat(groupJid: string, targets: string[], options: StartVoiceChatOptions = {}): Promise<Call> {
		if (this.starting.has(groupJid) || this.chats.has(groupJid)) {
			throw new Error(`A voice chat is already running in ${groupJid}`)
		}

		this.starting.add(groupJid)
		let call: Call
		try {
			call = await this.placeGroupCall(targets, { group: groupJid })
		} finally {
			this.starting.delete(groupJid)
		}

		this.enterVoiceChat(groupJid, call)
		if (options.timeoutMs === undefined && !options.signal) return call
		try {
			await this.untilActive(call, options)
		} catch (error) {
			await call.hangup().catch(() => {})
			throw error
		}

		return call
	}

	/**
	 * Joins the voice chat of a group. WhatsApp only lets you in after someone in the chat rings you,
	 * so this resolves once that happens (or already did) and the ring is accepted. Do not also
	 * `accept()` the same ring from an `incoming` listener.
	 */
	async acceptVoiceChatRing(
		groupJid: string,
		{ timeoutMs = 60_000, signal }: VoiceChatRingOptions = {}
	): Promise<Call> {
		if (this.chats.has(groupJid)) throw new Error(`Already in the voice chat of ${groupJid}`)
		const ring = await this.voiceChatRing(groupJid, timeoutMs, signal)
		const call = await ring.accept()
		this.enterVoiceChat(groupJid, call)
		return call
	}

	/** The voice chat this device started or joined in `groupJid`, while it lasts. */
	getVoiceChat(groupJid: string): Call | undefined {
		return this.chats.get(groupJid)
	}

	/** Leaves the voice chat of a group. Resolves `false` when this device is not in one. */
	async leaveVoiceChat(groupJid: string): Promise<boolean> {
		const call = this.chats.get(groupJid)
		if (!call) return false
		await call.hangup()
		return true
	}

	/** @internal */
	async accept(incoming: IncomingCall, options: CallMediaOptions): Promise<Call> {
		const engine = await this.ready
		if (!this.pending.has(incoming.id) || this.accepting.has(incoming.id)) {
			throw new Error(`Call ${incoming.id} is not ringing`)
		}

		// Checked here, before the engine starts answering, so the offer stays ringing to answer as voice.
		if (options.video && !incoming.isVideo) {
			throw new Error(`Call ${incoming.id} is a voice call; answer it without video, then startVideo()`)
		}

		// Claimed while the engine answers, so a second accept() or a reject() cannot race it. Once the
		// engine has started answering, a failure can have used up the offer, so it stops ringing here.
		this.accepting.add(incoming.id)
		try {
			const call = await this.track(
				engine.accept(incoming.id, !!options.video, options.fps),
				'incoming',
				incoming.isGroup ? 'group' : 'direct',
				options
			)
			this.pending.delete(incoming.id)
			return call
		} catch (error) {
			this.pending.delete(incoming.id)
			throw error
		} finally {
			this.accepting.delete(incoming.id)
		}
	}

	/** @internal */
	async reject(callId: string, from: string, creator: string): Promise<void> {
		const engine = await this.ready
		if (this.accepting.has(callId)) throw new Error(`Call ${callId} is being accepted`)
		const retained = this.pending.delete(callId)
		if (retained) {
			await engine.reject(callId)
		} else {
			await engine.rejectCall(callId, from, creator)
		}
	}

	/** Hangs up every call and stops listening to the socket. */
	async destroy(): Promise<void> {
		this.destroyed = true
		this.untap()
		this.sock.ev.off('connection.update', this.onConnection)
		this.sock.ev.off('call', this.onCallEvent)
		this.waves.clear()
		for (const cancel of this.joining) cancel(new Error('CallManager was destroyed'))
		await Promise.allSettled([...this.calls.values()].map(call => call.hangup()))
		this.pending.clear()
		this.engine?.disconnect()
	}

	/** Emits `error` when someone listens, otherwise logs through the socket's logger. */
	private reportError(error: unknown): void {
		if (this.listenerCount('error')) this.emit('error', error)
		else this.sock.logger?.error({ err: error }, 'baileys-voip: call handling failed')
	}

	private enterVoiceChat(groupJid: string, call: Call): void {
		this.chats.set(groupJid, call)
		call.once(CallStatus.Ended, () => {
			if (this.chats.get(groupJid) === call) this.chats.delete(groupJid)
		})
	}

	/** Resolves with the voice chat ring for `groupJid`, now or when someone rings from the chat. */
	private voiceChatRing(groupJid: string, timeoutMs: number, signal?: AbortSignal): Promise<IncomingCall> {
		const matches = (call: IncomingCall) => call.isVoiceChat && call.groupJid === groupJid
		const rung = [...this.pending.values()].find(matches)
		if (rung) return Promise.resolve(rung)
		return new Promise((resolve, reject) => {
			if (this.destroyed) return reject(new Error('CallManager was destroyed'))
			if (signal?.aborted) return reject(signal.reason)
			const cleanup = () => {
				clearTimeout(timer)
				signal?.removeEventListener('abort', onAbort)
				this.off('incoming', onIncoming)
				this.joining.delete(cancel)
			}
			const cancel = (error: unknown) => {
				cleanup()
				reject(error)
			}
			const onAbort = () => cancel(signal?.reason)
			const onIncoming = (call: IncomingCall) => {
				if (!matches(call)) return
				cleanup()
				resolve(call)
			}
			const timer = setTimeout(() => cancel(new Error(`Nobody rang from the voice chat of ${groupJid}`)), timeoutMs)
			this.on('incoming', onIncoming)
			this.joining.add(cancel)
			signal?.addEventListener('abort', onAbort, { once: true })
		})
	}

	/** Waits for `call` to become `Active`, within `timeoutMs` and until `signal` aborts. */
	private async untilActive(call: Call, { timeoutMs, signal }: StartVoiceChatOptions): Promise<void> {
		if (call.status === CallStatus.Active) return
		signal?.throwIfAborted()
		const controller = new AbortController()
		const onAbort = () => controller.abort(signal?.reason)
		signal?.addEventListener('abort', onAbort, { once: true })
		const timer =
			timeoutMs === undefined
				? undefined
				: setTimeout(
						() => controller.abort(new DOMException('Nobody joined the voice chat', 'TimeoutError')),
						timeoutMs
					)
		try {
			await Promise.race([
				once(call, CallStatus.Active, { signal: controller.signal }),
				once(call, CallStatus.Ended, { signal: controller.signal }).then(() => {
					throw new Error('The voice chat ended before anyone joined')
				})
			])
		} catch (error) {
			if (controller.signal.aborted) throw controller.signal.reason
			throw error
		} finally {
			clearTimeout(timer)
			signal?.removeEventListener('abort', onAbort)
			controller.abort()
		}
	}

	private async track(
		creating: Promise<WasmCall>,
		direction: 'outgoing' | 'incoming',
		kind: CallKind,
		options: CallMediaOptions
	): Promise<Call> {
		const created = await creating
		if (this.destroyed) {
			// destroy() hung up the calls it knew of; this one finished setting up after that.
			await created.terminate().catch(() => {})
			throw new Error('CallManager was destroyed')
		}

		const call = new Call(created, direction, { kind, video: !!options.video })
		this.calls.set(call.id, call)
		call.on('ended', () => this.calls.delete(call.id))
		call.refresh()
		return call
	}

	private async ingest(
		stanza: Uint8Array,
		voiceChat?: { callId: string; stage: VoiceChatStage }
	): Promise<CallStanzaAck> {
		const engine = await this.ready
		const ingested = (await engine.ingest(stanza)) as WireIngested
		const ack = ingested.ack === 'engine' ? 'handled' : 'baileys'
		if (this.destroyed) return ack
		// Notices first, then the stanza's own call, then controls that waited for it. The engine
		// has decided the ack by now, so a throwing listener is reported without changing it.
		const noticed = new Set<string>()
		for (const notice of ingested.notices) {
			noticed.add(notice.call_id)
			this.announce(() => this.notice(notice))
		}

		const { call } = ingested
		if (call) {
			const stage = call.action.call_id === voiceChat?.callId ? voiceChat.stage : undefined
			this.announce(() => this.dispatch(call, noticed, stage))
		}
		for (const control of ingested.controls) this.announce(() => this.dispatch(control, noticed))
		return ack
	}

	private announce(deliver: () => void): void {
		try {
			deliver()
		} catch (error) {
			this.reportError(error)
		}
	}

	private notice(notice: WireNotice): void {
		const waved = this.waves.delete(notice.call_id)
		// A voice chat that never rang here was neither missed nor answered elsewhere.
		if (!this.pending.delete(notice.call_id) && waved) return
		const info: MissedCallInfo = { from: notice.from, timestamp: notice.timestamp }
		if (notice.type === 'missed') this.emit('missed', notice.call_id, notice.reason, info)
		else this.emit('endedElsewhere', notice.call_id, notice.outcome, info)
	}

	private dispatch(wire: WireCall, noticed: ReadonlySet<string>, voiceChat?: VoiceChatStage): void {
		const action: WireAction = wire.action
		const call = this.calls.get(action.call_id)
		if (call) {
			call.signal(action)
			return
		}

		switch (action.type) {
			case 'offer': {
				if (wire.offline) return
				if (voiceChat === 'wave') {
					if (this.waves.has(action.call_id)) return
					this.waves.add(action.call_id)
					this.emit('voiceChat', {
						callId: action.call_id,
						creator: action.call_creator,
						from: wire.from,
						groupJid: action.group_jid ?? wire.group?.groupJid,
						participants: wire.group?.participants ?? []
					} satisfies VoiceChat)
					return
				}

				this.waves.delete(action.call_id)
				const incoming = new IncomingCall(this, wire, voiceChat === 'invite')
				this.pending.set(action.call_id, incoming)
				this.emit('incoming', incoming)
				return
			}

			case 'offer_notice':
				this.emit('groupCallNotice', {
					callId: action.call_id,
					creator: action.call_creator,
					from: wire.from,
					isVideo: !!action.is_video,
					isGroup: !!action.is_group
				} satisfies GroupCallNotice)
				return
			case 'terminate':
			case 'reject':
				this.waves.delete(action.call_id)
				// The engine reports unanswered calls as notices; this covers anything it did not.
				if (this.pending.delete(action.call_id) && !noticed.has(action.call_id)) {
					this.emit('missed', action.call_id, action.reason ?? 'remote', { from: wire.from, timestamp: wire.timestamp })
				}
		}
	}
}

export function createCallManager(sock: WASocket, options?: CallManagerOptions): CallManager {
	return new CallManager(sock, options)
}

export type { GroupCallRoster }
