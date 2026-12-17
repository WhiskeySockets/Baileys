import { proto } from 'protococktail'
import type { LIDMappingStore } from '../Signal/lid-mapping'
import type { UsernameMappingStore } from '../Signal/username-mapping'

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
}

export type SignalRepository = {
	/** Declare only when scoped decrypt and the full status-session lifecycle are supported. */
	supportsStatusSessions?: boolean
	decryptGroupMessage(opts: DecryptGroupSignalOpts): Promise<Uint8Array>
	processSenderKeyDistributionMessage(opts: ProcessSenderKeyDistributionMessageOpts): Promise<void>
	decryptMessage(opts: DecryptSignalProtoOpts): Promise<Uint8Array>
	encryptMessage(opts: EncryptMessageOpts): Promise<{
		type: 'pkmsg' | 'msg'
		ciphertext: Uint8Array
	}>
	encryptGroupMessage(opts: EncryptGroupMessageOpts): Promise<{
		senderKeyDistributionMessage: Uint8Array
		ciphertext: Uint8Array
	}>
	getSenderKeyDistributionMessage(opts: GetSenderKeyDistributionMessageOpts): Promise<Uint8Array>
	hasSenderKey(opts: GetSenderKeyDistributionMessageOpts): Promise<boolean>
	getSessionInfo(jid: string): Promise<{ baseKey: Uint8Array; registrationId: number } | null>
	injectE2ESession(opts: E2ESessionOpts): Promise<void>
	validateSession(jid: string, sessionScope?: 'status'): Promise<{ exists: boolean; reason?: string }>
	jidToSignalProtocolAddress(jid: string): string
	migrateSession(fromJid: string, toJid: string): Promise<{ migrated: number; skipped: number; total: number }>
	validateSession(jid: string, sessionScope?: 'status'): Promise<{ exists: boolean; reason?: string }>
	/** Omitted scope clears both stores; an explicit scope clears only that store. Implementations must honor it. */
	deleteSession(jids: string[], sessionScope?: 'default' | 'status'): Promise<void>
}

// Optimized repository with pre-loaded LID mapping store
export type UsernameMapping = {
	lid: string
	username: string
}

export interface SignalRepositoryWithLIDStore extends SignalRepository {
	lidMapping: LIDMappingStore
	usernameMapping?: UsernameMappingStore
	close?: () => void
}
