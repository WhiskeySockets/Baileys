/**
 * Shapes the WASM engine hands to TypeScript (rust/src/wire.rs). Jids are always strings. Fields of
 * a parsed stanza keep the wire's snake_case; everything the engine builds itself is camelCase.
 */

/** Media of a call link, a group call or a waiting room. */
export type CallMedia = 'audio' | 'video'

/** A reusable call link. */
export interface CallLink {
	token: string
	media: CallMedia
	/** `https://call.whatsapp.com/<media>/<token>` */
	url: string
}

/** A call link looked up without joining it. */
export interface CallLinkPreview {
	token: string
	media: CallMedia
	/** The link creator's user jid. */
	creator: string
	creatorPn?: string
	/** Joining puts you in a waiting room until an admin admits you. */
	waitingRoomEnabled: boolean
	/** You are an admin of this link. */
	isAdmin: boolean
}

export interface GroupCallDevice {
	jid: string
	platform?: string
	/** Relay participant id. */
	pid?: number
}

/** One user in a group call's roster. */
export interface GroupCallParticipant {
	/** User jid. */
	jid: string
	/** `connected` for someone in the call; other values (`invited`, `ringing`, ...) as WhatsApp sends them. */
	state?: string
	type?: string
	/** WhatsApp's error code for this entry, when it could not be reached. */
	error?: number
	devices: GroupCallDevice[]
}

/** One authoritative, transaction-ordered group call roster. */
export interface GroupCallRoster {
	callId: string
	callCreator: string
	/** The WhatsApp group the call belongs to, if any. */
	groupJid?: string
	transactionId: number
	media: CallMedia | string
	connectedLimit: number
	joinable: boolean
	avUpgradable: boolean
	participants: GroupCallParticipant[]
}

export interface WaitingRoomUser {
	jid: string
	pn?: string
	state: string
}

/** Who waits to be admitted to a call-link call. */
export interface WaitingRoom {
	callId: string
	callCreator: string
	linkToken: string
	media: CallMedia
	/** Joining needs approval. */
	enabled: boolean
	/** You may admit and deny. */
	isAdmin: boolean
	transactionId?: number
	users: WaitingRoomUser[]
}

export type ScreenShareState = 'started' | 'stopped'

/** Group, call-link and promoted calls: roster, waiting room, raised hands and screen shares. */
export interface GroupCallState {
	snapshot: GroupCallRoster | null
	waitingRoom: WaitingRoom | null
	raisedHands: string[]
	screenShares: { participant: string; state: ScreenShareState; screenShareId?: number }[]
}

/** WhatsApp's in-call video state of one direction. */
export type VideoState =
	| 'disabled'
	| 'enabled'
	| 'paused'
	| 'upgradeRequest'
	| 'upgradeAccept'
	| 'upgradeReject'
	| 'stopped'
	| 'upgradeRejectByTimeout'
	| 'upgradeCancel'
	| 'upgradeCancelByTimeout'
	| 'unknownPeer'
	| 'error'
	| 'unknown'

/** @internal One `<call>` action, as the engine parsed it. */
export interface WireAction {
	type: string
	call_id: string
	call_creator: string
	caller_pn?: string
	is_video?: boolean
	is_group?: boolean
	is_lightweight?: boolean
	announcement?: boolean
	silence_reason?: string
	joinable?: boolean
	group_jid?: string
	reason?: string
	state?: VideoState
	orientation?: number
	update?: GroupCallRoster
	room?: WaitingRoom
	raised?: boolean
}

/** @internal */
export interface WireCall {
	from: string
	stanza_id: string
	notify?: string
	offline: boolean
	timestamp?: number
	video_orientation?: number
	/** Roster carried by a group offer or invitation. */
	group?: GroupCallRoster
	action: WireAction
}

/** @internal */
export type WireNotice =
	| { type: 'missed'; from: string; call_id: string; timestamp: number; reason: 'offline' | 'remote' | 'unknown' }
	| {
			type: 'ended_elsewhere'
			from: string
			call_id: string
			timestamp: number
			outcome: 'accepted' | 'rejected' | 'unknown'
	  }

/** @internal What one ingested stanza produced. */
export interface WireIngested {
	/** `engine`: the engine sent or withheld the ack, Baileys must not send its own. */
	ack: 'host' | 'engine'
	notices: WireNotice[]
	call?: WireCall
	controls: WireCall[]
}

/** @internal A received access unit. */
export interface WireVideoFrame {
	data: Uint8Array
	keyframe: boolean
	/** Quarter turns clockwise, 0..3. */
	orientation: number
	sender?: string
	device?: string
	pid?: number
	timestamp: number
	generation: number
}

/** Events of one call, as the engine reports them. Every one is also emitted as `debug`. */
export type CallEngineEvent =
	| { type: 'relayAllocated' | 'mediaConnected' | 'relayAllocateTimedOut' | 'relayReconnectTimedOut' }
	| { type: 'relayAllocateFailed'; code: number }
	| { type: 'mediaSetupFailed'; reason: string }
	| { type: 'closed'; reason: string; detail?: string }
	| {
			type: 'peerVideoStateChanged'
			source: string
			callCreator: string
			state: VideoState
			orientation?: number
			/** The peer asks to upgrade the call to video; answer with `call.acceptVideo()`. */
			upgradeRequest: boolean
	  }
	| { type: 'videoKeyframeNeeded' | 'waitingRoomHeartbeatFailed' | 'groupRekeyFailed' }
	| { type: 'groupUpdated'; update: GroupCallRoster }
	| { type: 'waitingRoomUpdated'; room: WaitingRoom }
	| { type: 'groupControlRejected'; control: 'update' | 'epoch' | 'reaction' | 'unknown' }
	| { type: 'handRaised'; participant: string; raised: boolean }
	| { type: 'screenShareChanged'; participant: string; state: ScreenShareState; screenShareId?: number }
	| { type: 'reaction'; participant: string; device: string; pid?: number; emoji?: string; removed: boolean }
	| { type: 'audioSilent'; silentForMs: number; rtpReceived: number; framesProduced: number; reason: string }
	| { type: 'audioStalled'; silentForMs: number }
	| { type: string; [key: string]: unknown }
