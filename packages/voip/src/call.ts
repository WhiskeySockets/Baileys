import { EventEmitter } from 'node:events'
import type { AudioPlayer, FrameSink } from './player.js'
import { CallReceiver } from './receiver.js'
import { VideoPlayer, type VideoFrameSink } from './video-player.js'
import { VideoReceiver } from './video-receiver.js'
import type { WasmCall } from './wasm.js'
import type {
	CallEngineEvent,
	GroupCallParticipant,
	GroupCallRoster,
	GroupCallState,
	ScreenShareState,
	VideoState,
	WaitingRoom,
	WireVideoFrame
} from './wire.js'

export enum CallStatus {
	/** Outgoing: the offer is out, no device is ringing yet. */
	Offering = 'offering',
	/** Outgoing: the peer's devices are ringing. */
	Ringing = 'ringing',
	/** Call link: waiting in the waiting room for an admin to admit us. */
	Waiting = 'waiting',
	/** Answered; the media relay is being set up. */
	Connecting = 'connecting',
	/** Media flows. */
	Active = 'active',
	Ended = 'ended'
}

export type CallEndReason =
	| { by: 'local' }
	| { by: 'peer'; reason?: string }
	| { by: 'media'; reason: string; detail?: string }
	/** The Baileys socket closed. */
	| { by: 'connection' }

export interface CallState {
	status: CallStatus
	/** Set once `status` is `Ended`. */
	endReason?: CallEndReason
}

export interface CallStats {
	codec: 'mlow'
	rtpReceived: number
	audioFramesDecoded: number
	audioFramesDelivered: number
	audioFramesConcealed: number
	/** Frames decoded by the Opus decoder (participants that send standard Opus). */
	foreignFramesDecoded: number
	/** Frames dropped because no decoder for their codec was available. */
	audioFramesWithoutDecoder: number
	srtpUnprotectFailed: number
	inboundDropped: number
	sinkDropped: number
	videoRtpReceived: number
	videoAccessUnitsCompleted: number
	videoSinkDropped: number
	videoRtpLost: number
	peerKeyframeRequests: number
	/** Microphone frames dropped because the engine queue was full. */
	framesDropped: number
	/** Video access units dropped because the engine queue was full. */
	videoFramesDropped: number
}

/** What kind of call this is. A 1:1 call becomes `group` once someone else is invited. */
export type CallKind = 'direct' | 'group'

export interface VideoOptions {
	/**
	 * Frame rate of the access units you send, which sets the RTP clock step between them.
	 * Defaults to the subscribed VideoPlayer's resource rate, or 15.
	 */
	fps?: number
}

/** A reaction someone sent in a group call. */
export interface CallReaction {
	participant: string
	device: string
	/** The emoji, absent when `removed`. */
	emoji?: string
	removed: boolean
}

const userOf = (jid: string) => jid.replace(/:\d+@/, '@')

/**
 * A WhatsApp call: 1:1 or group, voice or video. Mirrors discord.js' VoiceConnection: a status with
 * `stateChange`, a player subscription for outgoing audio (and video) and a receiver for incoming
 * media.
 *
 * Events:
 * - `stateChange(oldState, newState)`, and one event per status name with the same arguments
 * - `error(error)`, `debug(event)` for every engine event
 * - video: `videoUpgradeRequest(jid)` when the peer asks to turn video on (answer with
 *   `acceptVideo()`), `peerVideo(state, jid)` when a peer's video state changes,
 *   `keyframeNeeded()` when the engine wants an IDR from us
 * - group: `rosterUpdate(roster)`, `participantJoin(participant)`, `participantLeave(participant)`,
 *   `handRaised(jid, raised)`, `reaction(reaction)`, `screenShare(jid, state)`,
 *   `waitingRoom(room)`
 */
export class Call extends EventEmitter {
	readonly receiver: CallReceiver
	/** Incoming video, per sender. Also reachable as `call.receiver.video(jid)`. */
	readonly videoReceiver: VideoReceiver
	private current: CallState
	private player: AudioPlayer | undefined
	private videoPlayer: VideoPlayer | undefined
	/** Identity of the current subscription of each kind, so a stale handle cannot detach a newer one. */
	private audioSubscription: object | undefined
	private videoSubscription: object | undefined
	private framesDropped = 0
	private videoFramesDropped = 0
	private localHangup = false
	private hangingUp: Promise<void> | undefined
	private peerReason: string | undefined
	private mediaClose: { reason: string; detail?: string } | undefined
	private lostConnection = false
	private eventsDrained = false
	private sendingVideo: boolean
	/**
	 * Bumped by stopVideo(), so a start that completes after a stop leaves video off. A start that
	 * fails changes nothing, so it cannot cancel an earlier start.
	 */
	private videoStops = 0
	/**
	 * Video starts and stops reach the engine one at a time, in call order. A start can wait on the
	 * engine (a group call's lock), and a stop that overtook it would leave the engine sending.
	 */
	private videoQueue: Promise<void> = Promise.resolve()
	private grouped: boolean
	private cachedPeer: string | undefined
	private readonly useCachedPeer: boolean
	private unsubscribePcm: (() => void) | undefined
	/** Connected participants of the last roster, by user jid. */
	private connected = new Map<string, GroupCallParticipant>()
	private readonly sink: FrameSink = {
		ready: () => this.current.status === CallStatus.Active,
		writeFrame: frame => {
			if (!this.wasm.pushPcm(frame)) this.framesDropped++
		}
	}

	private readonly videoSink: VideoFrameSink = {
		ready: () => this.current.status === CallStatus.Active && this.sendingVideo,
		writeVideoFrame: frame => {
			if (!this.wasm.pushVideo(frame.data, frame.timestamp >>> 0)) this.videoFramesDropped++
		}
	}

	/** @internal */
	constructor(
		private readonly wasm: WasmCall,
		readonly direction: 'outgoing' | 'incoming',
		options: { kind?: CallKind; video?: boolean } = {}
	) {
		super()
		this.grouped = options.kind === 'group'
		this.sendingVideo = options.video ?? false
		const wasmWithPush = this.wasm as WasmCall & {
			onPcm?: (cb: (frame: Int16Array) => void) => () => void
		}
		const hasPushPcm = typeof wasmWithPush.onPcm === 'function'
		this.useCachedPeer = hasPushPcm
		if (hasPushPcm) this.cachedPeer = this.wasm.peer
		this.videoReceiver = new VideoReceiver({ requestKeyframe: () => this.wasm.requestPeerKeyframe(true) })
		this.receiver = new CallReceiver(
			() => (this.useCachedPeer ? (this.cachedPeer ?? (this.cachedPeer = this.wasm.peer)) : this.peer),
			this.videoReceiver
		)
		this.current = { status: direction === 'outgoing' ? CallStatus.Offering : CallStatus.Connecting }
		void this.pumpEvents()
		if (hasPushPcm) {
			this.unsubscribePcm = wasmWithPush.onPcm!((frame: Int16Array) => this.receiver.frame(frame)) as () => void
		} else {
			void this.pumpAudio()
		}

		void this.pumpVideo()
		void this.wasm.waitEnded().then(() => this.refresh())
	}

	get id(): string {
		return this.wasm.id
	}

	/**
	 * The other side: the answering device (or the user, before one answered) of a 1:1 call, and
	 * `<call-id>@call` for a group call.
	 */
	get peer(): string {
		return this.wasm.peer
	}

	/** Who started the call. */
	get creator(): string {
		return this.wasm.creator
	}

	get kind(): CallKind {
		if (!this.grouped && this.wasm.groupState() !== undefined) this.grouped = true
		return this.grouped ? 'group' : 'direct'
	}

	get isGroup(): boolean {
		return this.kind === 'group'
	}

	get state(): CallState {
		return this.current
	}

	get status(): CallStatus {
		return this.current.status
	}

	get muted(): boolean {
		return this.wasm.isMuted()
	}

	/** True while we send video. */
	get videoEnabled(): boolean {
		return this.sendingVideo
	}

	/** WhatsApp's video state of each direction, or undefined once the call ended. */
	get videoStates(): { local: VideoState; peer: VideoState } | undefined {
		return this.wasm.videoStates() as { local: VideoState; peer: VideoState } | undefined
	}

	/** @internal The media engine's counters as a debug string, for diagnostics. Not a stable format. */
	get mediaStats(): string {
		return (this.wasm as unknown as { mediaStats(): string }).mediaStats()
	}

	/** Roster, waiting room, raised hands and screen shares. Undefined for a 1:1 call. */
	get groupState(): GroupCallState | undefined {
		return this.wasm.groupState() as GroupCallState | undefined
	}

	/** Everyone connected to a group call (you included), from the latest roster. Empty for a 1:1 call. */
	get participants(): GroupCallParticipant[] {
		return (this.groupState?.snapshot?.participants ?? []).filter(participant => participant.state === 'connected')
	}

	/** The waiting room of a call-link call, when it has one. */
	get waitingRoom(): WaitingRoom | undefined {
		return this.groupState?.waitingRoom ?? undefined
	}

	/**
	 * Plays `player` into this call: an AudioPlayer for the microphone side, a VideoPlayer for the
	 * camera side. A call has at most one of each; subscribing replaces it. A VideoPlayer only
	 * sends while video is on (`startVideo()`, an accepted upgrade or a video call).
	 */
	subscribe(player: AudioPlayer): { player: AudioPlayer; unsubscribe(): void }
	subscribe(player: VideoPlayer): { player: VideoPlayer; unsubscribe(): void }
	subscribe(player: AudioPlayer | VideoPlayer): { player: AudioPlayer | VideoPlayer; unsubscribe(): void } {
		const subscription = {}
		if (player instanceof VideoPlayer) {
			this.videoPlayer?.unsubscribe(this.videoSink)
			this.videoPlayer = player
			this.videoSubscription = subscription
			player.subscribe(this.videoSink)
			return {
				player,
				unsubscribe: () => {
					if (this.videoSubscription !== subscription) return
					player.unsubscribe(this.videoSink)
					this.videoPlayer = undefined
					this.videoSubscription = undefined
				}
			}
		}

		this.player?.unsubscribe(this.sink)
		this.player = player
		this.audioSubscription = subscription
		player.subscribe(this.sink)
		return {
			player,
			unsubscribe: () => {
				if (this.audioSubscription !== subscription) return
				player.unsubscribe(this.sink)
				this.player = undefined
				this.audioSubscription = undefined
			}
		}
	}

	/** Mutes the microphone side and tells the other side, like the mute button in the app. */
	async setMuted(muted: boolean): Promise<void> {
		await this.wasm.setMuted(muted)
	}

	/**
	 * Turns our video on. In a 1:1 call this asks the peer to upgrade to video; in a group call
	 * whose media is video it starts sending. Frames come from the subscribed VideoPlayer.
	 */
	async startVideo(options: VideoOptions = {}): Promise<void> {
		const stops = this.videoStops
		await this.queueVideo(() => this.wasm.startVideo(this.fps(options)))
		this.videoStarted(stops)
	}

	/** Accepts the peer's request to upgrade to video (`videoUpgradeRequest`), sending ours too. */
	async acceptVideo(options: VideoOptions = {}): Promise<void> {
		const stops = this.videoStops
		await this.queueVideo(() => this.wasm.acceptVideo(this.fps(options)))
		this.videoStarted(stops)
	}

	/** Turns our video back on after `stopVideo()` in a call that is already video. */
	async resumeVideo(options: VideoOptions = {}): Promise<void> {
		const stops = this.videoStops
		await this.queueVideo(() => this.wasm.resumeVideo(this.fps(options)))
		this.videoStarted(stops)
	}

	/**
	 * The engine turned our video on. A call that ended meanwhile stays without video, and so does
	 * one where stopVideo() was called meanwhile.
	 */
	private videoStarted(stops: number): void {
		if (this.current.status === CallStatus.Ended || stops !== this.videoStops) return
		this.sendingVideo = true
		this.videoPlayer?.requestKeyframe()
	}

	/** Stops sending video. The other side's video keeps arriving. */
	async stopVideo(): Promise<void> {
		this.videoStops++
		this.sendingVideo = false
		await this.queueVideo(() => this.wasm.stopVideo())
	}

	/** Runs `op` after every video start or stop called before it, whether those succeeded or not. */
	private queueVideo(op: () => Promise<void>): Promise<void> {
		const run = this.videoQueue.then(op, op)
		this.videoQueue = run.then(
			() => {},
			() => {}
		)
		return run
	}

	/** Re-sends a video upgrade request the peer has not answered yet. */
	async reRequestVideoUpgrade(): Promise<void> {
		await this.wasm.reRequestVideoUpgrade()
	}

	/** Rotation of our camera in quarter turns clockwise (0 to 3). */
	async setVideoOrientation(quarterTurns: 0 | 1 | 2 | 3): Promise<void> {
		await this.wasm.setVideoOrientation(quarterTurns)
	}

	/** Asks the other side (every video sender, in a group) for a keyframe. Throttled. */
	requestKeyframe(): void {
		this.wasm.requestPeerKeyframe(true)
	}

	/** Forward error correction on our video in a 1:1 call. On by default. */
	setVideoFec(enabled: boolean): void {
		this.wasm.setVideoFec(enabled)
	}

	/** Invites `jid` (a user not in the call yet). A 1:1 call becomes a group call. */
	async invite(jid: string): Promise<void> {
		await this.wasm.inviteParticipant(jid)
		this.grouped = true
	}

	/** Rings `jid` again, a roster member who is not connected. */
	async ring(jid: string): Promise<void> {
		await this.wasm.ringParticipant(jid)
	}

	/** Raises (or lowers) our hand in a group call. */
	async raiseHand(raised = true): Promise<void> {
		await this.wasm.setHandRaised(raised)
	}

	/** Sends an emoji reaction in a group call; an empty string removes ours. */
	react(emoji: string): void {
		this.wasm.sendReaction(emoji)
	}

	/** Marks our video as a screen share, or back as camera with `stopScreenShare()`. */
	async startScreenShare(screenShareId?: number): Promise<void> {
		await this.wasm.startScreenShare(screenShareId)
	}

	async stopScreenShare(): Promise<void> {
		await this.wasm.stopScreenShare()
	}

	/** Call links: require (or stop requiring) an admin to admit people. */
	async setApprovalRequired(required: boolean): Promise<void> {
		await this.wasm.setApprovalRequired(required)
	}

	/** Call links: lets `jid` in from the waiting room. */
	async admit(jid: string): Promise<void> {
		await this.wasm.admitWaitingUser(jid)
	}

	/** Call links: turns `jid` away from the waiting room. */
	async deny(jid: string): Promise<void> {
		await this.wasm.denyWaitingUser(jid)
	}

	stats(): CallStats {
		return {
			codec: 'mlow',
			...(this.wasm.stats() as Omit<CallStats, 'codec' | 'framesDropped' | 'videoFramesDropped'>),
			framesDropped: this.framesDropped,
			videoFramesDropped: this.videoFramesDropped
		}
	}

	/** Hangs up (leaves, in a group call). Safe to call more than once, also concurrently. */
	hangup(): Promise<void> {
		if (this.current.status === CallStatus.Ended) return Promise.resolve()
		this.hangingUp ??= (async () => {
			this.localHangup = true
			await this.wasm.terminate()
			this.end({ by: 'local' })
		})()
		return this.hangingUp
	}

	/** Alias of `hangup()`, for discord.js muscle memory. */
	destroy(): Promise<void> {
		return this.hangup()
	}

	/** @internal A signaling stanza for this call arrived. */
	signal(action: { type: string; reason?: string }): void {
		// A `busy` or `enc` reject comes from one device; the others keep ringing. In a group call
		// a terminate from one participant only means they left.
		if (!this.isGroup) {
			if (action.type === 'terminate') this.peerReason = action.reason ?? 'terminate'
			if (action.type === 'reject' && !action.reason) this.peerReason = 'declined'
		} else if (action.type === 'terminate' && action.reason === 'group_call_ended') {
			this.peerReason = action.reason
		}

		this.refresh()
	}

	/** @internal WhatsApp reported the peer's device ringing. */
	ringing(): void {
		if (this.direction === 'outgoing' && this.current.status === CallStatus.Offering) this.setStatus(CallStatus.Ringing)
	}

	/** @internal The socket closed; the engine is ending every call locally. */
	connectionLost(): void {
		this.lostConnection = true
	}

	/** @internal Re-reads the engine's phase. */
	refresh(): void {
		if (this.useCachedPeer) this.cachedPeer = this.wasm.peer
		if (this.current.status === CallStatus.Ended) return
		const phase = this.wasm.phase()
		// The engine never moves a group or call-link call to `active`: it has no single media-ready
		// moment. It is up once someone besides us is connected in the roster, and its media (which
		// the engine holds back until the call key is installed) has to flow from then on.
		const groupUp =
			this.isGroup &&
			(this.groupState?.snapshot?.participants ?? []).filter(participant => participant.state === 'connected').length >
				1
		if (groupUp && (phase === 'calling' || phase === 'ringing' || phase === 'connecting')) {
			return this.setStatus(CallStatus.Active)
		}

		switch (phase) {
			case 'calling':
				return this.setStatus(this.direction === 'outgoing' ? CallStatus.Offering : CallStatus.Connecting)
			case 'ringing':
				return this.setStatus(this.direction === 'outgoing' ? CallStatus.Ringing : CallStatus.Connecting)
			case 'waiting':
				return this.setStatus(CallStatus.Waiting)
			case 'connecting':
				return this.setStatus(CallStatus.Connecting)
			case 'active':
				// A group call has no single media-ready moment; its roster says who is in.
				return this.setStatus(this.wasm.mediaConnected() || this.isGroup ? CallStatus.Active : CallStatus.Connecting)
			default:
				return this.endedByEngine()
		}
	}

	private fps(options: VideoOptions): number | undefined {
		if (options.fps) return options.fps
		const state = this.videoPlayer?.state
		return state && 'resource' in state ? state.resource.fps : undefined
	}

	/**
	 * The engine says the call is over. The reason comes from what we saw: a local hangup, a peer
	 * terminate, a closed socket, or a media failure (which arrives on the event stream, so wait for
	 * that stream to drain before blaming the peer).
	 */
	private endedByEngine(): void {
		if (this.localHangup) return this.end({ by: 'local' })
		if (this.lostConnection) return this.end({ by: 'connection' })
		if (this.peerReason) return this.end({ by: 'peer', reason: this.peerReason })
		if (this.mediaClose) return this.end({ by: 'media', ...this.mediaClose })
		if (!this.eventsDrained) {
			// The event stream ends with the call; this is only a backstop.
			setTimeout(() => {
				this.eventsDrained = true
				this.refresh()
			}, 1_000).unref?.()
			return
		}

		this.end({ by: 'peer' })
	}

	private setStatus(status: CallStatus): void {
		if (this.current.status === status) return
		const previous = this.current
		this.current = { status }
		this.emit('stateChange', previous, this.current)
		this.emit(status, previous, this.current)
	}

	private end(reason: CallEndReason): void {
		if (this.current.status === CallStatus.Ended) return
		const previous = this.current
		this.current = { status: CallStatus.Ended, endReason: reason }
		this.player?.unsubscribe(this.sink)
		this.player = undefined
		this.audioSubscription = undefined
		this.videoPlayer?.unsubscribe(this.videoSink)
		this.videoPlayer = undefined
		this.videoSubscription = undefined
		this.sendingVideo = false
		this.unsubscribePcm?.()
		this.unsubscribePcm = undefined
		this.receiver.close()
		this.videoReceiver.close()
		this.emit('stateChange', previous, this.current)
		this.emit(CallStatus.Ended, previous, this.current)
	}

	/** Emits join and leave events against the previous roster's connected set. */
	private roster(update: GroupCallRoster): void {
		this.grouped = true
		const next = new Map(
			update.participants
				.filter(participant => participant.state === 'connected')
				.map(participant => [participant.jid, participant] as const)
		)
		const previous = this.connected
		this.connected = next
		this.emit('rosterUpdate', update)
		for (const [jid, participant] of next) {
			if (!previous.has(jid)) this.emit('participantJoin', participant)
		}

		for (const [jid, participant] of previous) {
			if (!next.has(jid)) this.emit('participantLeave', participant)
		}

		this.refresh()
	}

	private handle(event: CallEngineEvent): void {
		switch (event.type) {
			case 'mediaConnected':
				this.refresh()
				break
			case 'closed': {
				const { reason, detail } = event as { reason?: string; detail?: string }
				if (reason !== 'local') {
					this.mediaClose = { reason: reason ?? 'unknown', detail }
					if (!this.localHangup && !this.peerReason && !this.lostConnection)
						this.end({ by: 'media', ...this.mediaClose })
				}

				break
			}

			case 'relayAllocateFailed':
			case 'relayAllocateTimedOut':
			case 'mediaSetupFailed':
			case 'relayReconnectTimedOut': {
				// An allocation failure carries the relay's status code, a setup failure a reason.
				const { code, reason } = event as { code?: number; reason?: string }
				const detail = code ?? reason
				// Without an 'error' listener the failure still ends the call through 'closed'.
				if (this.listenerCount('error')) {
					const suffix = detail === undefined || detail === '' ? '' : ` (${detail})`
					this.emit('error', new Error(`call media failed: ${event.type}${suffix}`))
				}

				break
			}

			case 'videoKeyframeNeeded':
				this.videoPlayer?.requestKeyframe()
				this.emit('keyframeNeeded')
				break
			case 'peerVideoStateChanged': {
				const { source, state, upgradeRequest } = event as {
					source: string
					state: VideoState
					upgradeRequest: boolean
				}
				this.emit('peerVideo', state, source)
				if (upgradeRequest) this.emit('videoUpgradeRequest', source)
				break
			}

			case 'groupUpdated':
				this.roster((event as { update: GroupCallRoster }).update)
				break
			case 'waitingRoomUpdated':
				this.grouped = true
				this.emit('waitingRoom', (event as { room: WaitingRoom }).room)
				this.refresh()
				break
			case 'handRaised': {
				const { participant, raised } = event as { participant: string; raised: boolean }
				this.emit('handRaised', participant, raised)
				break
			}

			case 'screenShareChanged': {
				const { participant, state } = event as { participant: string; state: ScreenShareState }
				this.emit('screenShare', participant, state)
				break
			}

			case 'reaction': {
				const { participant, device, emoji, removed } = event as CallReaction
				this.emit('reaction', { participant, device, emoji, removed } satisfies CallReaction)
				break
			}
		}

		this.emit('debug', event)
	}

	private async pumpEvents(): Promise<void> {
		for (;;) {
			const event = (await this.wasm.nextEvent()) as CallEngineEvent | undefined
			if (!event) break
			this.handle(event)
		}

		this.eventsDrained = true
		this.refresh()
	}

	private async pumpAudio(): Promise<void> {
		for (;;) {
			const frame = await this.wasm.pullPcm()
			if (!frame) break
			this.receiver.frame(frame)
		}
	}

	private async pumpVideo(): Promise<void> {
		for (;;) {
			const frame = (await this.wasm.pullVideo()) as WireVideoFrame | undefined
			if (!frame) break
			// 1:1 video carries no sender; it is the peer.
			const device = frame.device ?? this.peer
			this.videoReceiver.frame({
				data: frame.data,
				keyframe: frame.keyframe,
				orientation: (frame.orientation & 3) * 90,
				sender: frame.sender ?? userOf(device),
				device,
				timestamp: frame.timestamp
			})
		}
	}
}
