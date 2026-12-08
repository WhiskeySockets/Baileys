/**
 * Contract between the TypeScript layer and the WASM module built from packages/voip/rust.
 *
 * The WASM module wraps whatsapp-rust's `voip::direct` API (DirectCallHost + call_pcm / accept_pcm /
 * ingest / terminate) and its resident media engine (WacoreVoipMediaBackend::with_host). Everything
 * in this file is implemented in TypeScript and handed to the WASM module as plain JS objects.
 *
 * Nodes cross the boundary as WhatsApp binary-encoded bytes (the same bytes Baileys'
 * `encodeBinaryNode` produces and `decodeBinaryNode` reads, leading flag byte included), so no JSON
 * node shape has to be kept in sync with wacore.
 */

/** A device jid and its encrypted call key, one per device in `<offer>`. */
export interface HostDeviceKey {
	jid: string
	type: 'pkmsg' | 'msg'
	ciphertext: Uint8Array
}

export interface HostCallKeys {
	deviceKeys: HostDeviceKey[]
	/** Every device that should ring, including ones that could not be keyed. */
	ringDevices: string[]
	/** Encoded ADVSignedDeviceIdentity, set when any key is a pkmsg. */
	deviceIdentity?: Uint8Array
}

/** How `encryptForDevices` treats a device it cannot key. */
export type DeviceKeyPolicy = 'skipUnverifiablePrekeys' | 'requireAll'

/** Implemented on a Baileys socket by `createVoipHost(sock)` (src/baileys-host.ts). */
export interface VoipHost {
	/** Own LID, as a full device jid (`user:device@lid`). */
	ownLid(): string | undefined
	/** Own PN, as a full device jid (`user:device@s.whatsapp.net`). */
	ownPn(): string | undefined
	isConnected(): boolean
	generateRequestId(): string
	/** The same user in the other namespace (PN <-> LID), if known. */
	namespaceAlias(jid: string): Promise<string | undefined>
	/** Store a LID <-> PN mapping learned from a call stanza. */
	learnIdentity(lid: string, pn: string, offline: boolean, hasUsername: boolean): Promise<void>
	/** The peer's LID user jid; fetches devices when the mapping is unknown. Throws when none. */
	resolvePeer(jid: string): Promise<string>
	/** Lists the peer's devices, asserts sessions and Signal-encrypts `plaintext` for each. */
	prepareKeys(peer: string, plaintext: Uint8Array): Promise<HostCallKeys>
	/**
	 * Device jids of `users` (user jids) from a usync device query, deduplicated. Hosted devices
	 * (`@hosted`, `@hosted.lid`, device 99) cannot take calls and are left out.
	 */
	userDevices(users: string[]): Promise<string[]>
	/** User jids of the members of `group`, from the group's metadata. */
	groupParticipants(group: string): Promise<string[]>
	/**
	 * Asserts Signal sessions with `devices` and encrypts `plaintext` pairwise for each, like
	 * `prepareKeys` does for one peer, and `ringDevices` is `devices`.
	 *
	 * With `skipUnverifiablePrekeys` (offers, the default) devices that fail to encrypt, or would need a
	 * pkmsg without the device identity, are reported and skipped, and it throws only when no device
	 * could be keyed. With `requireAll` (a group call's key rotation, which every connected device
	 * must receive) any such device fails the whole request.
	 */
	encryptForDevices(devices: string[], plaintext: Uint8Array, policy?: DeviceKeyPolicy): Promise<HostCallKeys>
	/**
	 * Sends Baileys' generic `<ack>` for a received `<call>` stanza (binary-encoded) right away. The
	 * engine calls this before slow work it owns the ack for (a group call's key fan-out); typed acks
	 * it builds itself go through `sendNode`. When the Baileys socket cannot hand acks over (no
	 * `setCallStanzaHandler`), Baileys has already acked the stanza and this sends nothing.
	 */
	sendAck(stanza: Uint8Array): Promise<void>
	decrypt(from: string, type: 'pkmsg' | 'msg', ciphertext: Uint8Array): Promise<Uint8Array>
	/** The stored tc token for `jid`, if any and not expired. */
	readToken(jid: string): Promise<Uint8Array | undefined>
	/** Issue a tc token to `jid` when Baileys' own rules say one is due. Never throws. */
	issueToken(jid: string): Promise<void>
	/** Sends a binary-encoded node on the socket. */
	sendNode(node: Uint8Array): Promise<void>
	/**
	 * Registers an ack waiter for stanza `id` synchronously. `promise` resolves with the encoded
	 * `<ack>` (or `<receipt>`/`<iq>`) answering it; `cancel` releases the waiter.
	 */
	watchAck(id: string): { promise: Promise<Uint8Array>; cancel(): void }
	/** Dials the media relay. See RelayDialer. */
	dialRelay: RelayDialer
}

export interface RelayEndpoint {
	ip: string
	port: number
	/** `a=ice-ufrag` of the synthetic SDP answer. */
	iceUfrag: string
	/** `a=ice-pwd` of the synthetic SDP answer. Secret. */
	icePwd: string
}

export interface RelayEvents {
	/** One relay packet (STUN, RTP or RTCP). */
	onPacket(packet: Uint8Array): void
	onClose(reason?: string): void
}

export interface RelayChannel {
	send(packet: Uint8Array): void
	close(): void
	/**
	 * Bytes accepted by `send` but not yet on the wire. The engine drops queued video whole, and
	 * waits for a keyframe, once this passes a small backlog. Optional: without it nothing is shed.
	 */
	bufferedAmount?(): number
}

/**
 * Opens the DTLS -> SCTP -> DataChannel (id 0, negotiated, unordered, no retransmits) link to a
 * relay and resolves once the channel is open. Implemented with node-datachannel in Node and
 * RTCPeerConnection in browsers (src/relay/*.ts).
 */
export type RelayDialer = (endpoint: RelayEndpoint, events: RelayEvents) => Promise<RelayChannel>
