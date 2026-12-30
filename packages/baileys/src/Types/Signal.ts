import type { proto } from 'protococktail'
import type { LIDMappingStore } from '../Signal/lid-mapping'

type DecryptGroupSignalOpts = {
	group: string
	authorJid: string
	msg: Uint8Array
}

type ProcessSenderKeyDistributionMessageOpts = {
	item: proto.Message.ISenderKeyDistributionMessage
	authorJid: string
}

type DecryptSignalProtoOpts = {
	/** Isolate pairwise status sessions; deletion, migration and identity changes must cover both stores. */
	sessionScope?: 'status'
	jid: string
	type: 'pkmsg' | 'msg'
	ciphertext: Uint8Array
}

type EncryptMessageOpts = {
	jid: string
	data: Uint8Array
}

type EncryptGroupMessageOpts = {
	group: string
	data: Uint8Array
	meId: string
}

type GetSenderKeyDistributionMessageOpts = {
	group: string
	meId: string
}

type PreKey = {
	keyId: number
	publicKey: Uint8Array
}

type SignedPreKey = PreKey & {
	signature: Uint8Array
}

type E2ESession = {
	registrationId: number
	identityKey: Uint8Array
	signedPreKey: SignedPreKey
	preKey?: PreKey
}

type E2ESessionOpts = {
	jid: string
	session: E2ESession
	/** Keeps a working session with the same identity key that is there by now instead of replacing it. */
	onlyIfMissing?: boolean
}

/** Encrypts and decrypts messages with the Signal protocol. */
export type SignalRepository = {
	/** Declare only when scoped decrypt and the full status-session lifecycle are supported. */
	supportsStatusSessions?: boolean
	/** Decrypts a group message. */
	decryptGroupMessage(opts: DecryptGroupSignalOpts): Promise<Uint8Array>
	/** Saves the group key another device sent. */
	processSenderKeyDistributionMessage(opts: ProcessSenderKeyDistributionMessageOpts): Promise<void>
	/** Decrypts a message sent to this device alone. */
	decryptMessage(opts: DecryptSignalProtoOpts): Promise<Uint8Array>
	/** Encrypts a message for one device. `type` is `'pkmsg'` when the message starts the session. */
	encryptMessage(opts: EncryptMessageOpts): Promise<{
		type: 'pkmsg' | 'msg'
		ciphertext: Uint8Array
	}>
	/** Encrypts a message for a group, and returns the group key that devices without it need. */
	encryptGroupMessage(opts: EncryptGroupMessageOpts): Promise<{
		senderKeyDistributionMessage: Uint8Array
		ciphertext: Uint8Array
		/**
		 * Our stored key was missing or damaged and a new one took its place, so every device needs the group key again.
		 * Whoever sets this must also delete the group's `sender-key-memory`, in the same save as the new key.
		 */
		senderKeyReplaced?: boolean
	}>
	/** Makes the message that carries this device's key for a group. Rejects if the stored key is damaged. */
	getSenderKeyDistributionMessage(opts: GetSenderKeyDistributionMessageOpts): Promise<Uint8Array>
	/** Tells whether there is a key for a sender in a group. */
	hasSenderKey(opts: GetSenderKeyDistributionMessageOpts): Promise<boolean>
	/** Reads the base key and registration ID of a session, or `null` if there is no session. */
	getSessionInfo(jid: string): Promise<{ baseKey: Uint8Array; registrationId: number } | null>
	/** Starts a session from the keys of another device. */
	injectE2ESession(opts: E2ESessionOpts): Promise<void>
	/** Tells whether there is a session that works, and why not if there isn't. */
	validateSession(jid: string, sessionScope?: 'status'): Promise<{ exists: boolean; reason?: string }>
	/** Turns a device's JID into its Signal address. */
	jidToSignalProtocolAddress(jid: string): string
	/** Moves sessions from a phone number to the LID of the same person. */
	migrateSession(fromJid: string, toJid: string): Promise<{ migrated: number; skipped: number; total: number }>
	/**
	 * Which of these phone numbers may have a session `migrateSession` can move. Without it, every new pair is tried.
	 * With `confirmDevices`, only the ones that have a session now, as a known device doesn't need to have one.
	 */
	pnsWithSession?(pns: string[], options?: { confirmDevices?: boolean }): Promise<string[]>
	validateSession(jid: string, sessionScope?: 'status'): Promise<{ exists: boolean; reason?: string }>
	/** Omitted scope clears both stores; an explicit scope clears only that store. Implementations must honor it. */
	deleteSession(jids: string[], sessionScope?: 'default' | 'status'): Promise<void>
}

// Optimized repository with pre-loaded LID mapping store
/** A {@link SignalRepository} that also knows which phone numbers and LIDs belong together. */
export interface SignalRepositoryWithLIDStore extends SignalRepository {
	/** The phone numbers and LIDs that belong together. */
	lidMapping: LIDMappingStore
	/** Stops the caches it uses. */
	close?: () => void
}
