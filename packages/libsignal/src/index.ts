/**
 * Signal Protocol sessions and sender keys on the Baileys core.
 *
 * Operations are plain async functions over a small store interface: each
 * one reads the rows it needs, runs the protocol in the core, and passes
 * everything it changed to `store.commit` in a single call.
 */
export { addressToString, createAddress, parseAddress, type SignalAddress } from './address.js'
export { isSignalError, SignalError, type SignalErrorCode, UntrustedIdentityError } from './errors.js'
export {
	createSenderKeyDistribution,
	groupDecrypt,
	groupEncrypt,
	processSenderKeyDistribution,
	senderKeyId
} from './group.js'
export {
	generateIdentityKeyPair,
	generatePreKey,
	generateRegistrationId,
	generateSignedPreKey,
	type PreKey,
	type SignedPreKey
} from './keys.js'
export {
	decrypt,
	deleteSession,
	type EncryptedMessage,
	encrypt,
	hasSession,
	type MessageType,
	type PreKeyBundle,
	processPreKeyBundle
} from './session.js'
export type {
	KeyPair,
	LocalIdentity,
	MaybePromise,
	RecordRef,
	RecordType,
	SenderKeyStore,
	SessionStore,
	SignalLogger,
	SignalOptions,
	SignalStore,
	SignalWrites,
	SignedPreKeyPair,
	StoredSession
} from './store.js'
