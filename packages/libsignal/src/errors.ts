/**
 * Stable error codes. Branch on `error.code`, not on the message: messages
 * carry the core's detail and may change between releases.
 */
export type SignalErrorCode =
	/** The store's `isTrustedIdentity` rejected the peer's identity key. */
	| 'UNTRUSTED_IDENTITY'
	/** There is no session to encrypt with, or none that matches the message. */
	| 'NO_SESSION'
	/** The message is malformed, fails its MAC, or is too far ahead. */
	| 'INVALID_MESSAGE'
	/** The message key was already used: the message was decrypted before. */
	| 'DUPLICATE_MESSAGE'
	/** A prekey message names a one-time or signed pre-key the store does not have. */
	| 'MISSING_PRE_KEY'
	/** A key or signature has the wrong length or format. */
	| 'INVALID_KEY'
	/** A peer's pre-key bundle is malformed or its signature does not verify. */
	| 'INVALID_BUNDLE'
	/** The stored session record cannot be read. */
	| 'INVALID_SESSION'
	/** A 6.x session record holds more skipped message keys than the core imports. */
	| 'LEGACY_SESSION_IMPORT_LIMIT'
	/** The updated session cannot be written in the 6.x JSON shape. */
	| 'LEGACY_FORMAT_UNREPRESENTABLE'
	/** A sender-key operation failed: no sender key for the group, or a bad record. */
	| 'SENDER_KEY_ERROR'
	/** Anything the categories above do not cover. */
	| 'PROTOCOL_ERROR'

export class SignalError extends Error {
	readonly code: SignalErrorCode

	constructor(code: SignalErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options)
		this.name = 'SignalError'
		this.code = code
	}
}

export class UntrustedIdentityError extends SignalError {
	/** The address string the identity was checked for. */
	readonly address: string
	readonly identityKey: Uint8Array

	constructor(address: string, identityKey: Uint8Array) {
		super('UNTRUSTED_IDENTITY', `untrusted identity key for ${address}`)
		this.name = 'UntrustedIdentityError'
		this.address = address
		this.identityKey = identityKey
	}
}

export const isSignalError = (error: unknown, code?: SignalErrorCode): error is SignalError =>
	error instanceof SignalError && (code === undefined || error.code === code)

/** The core rejects with plain strings, or with Errors that may carry a `code`. */
const describe = (error: unknown): { message: string; code?: string } => {
	if (typeof error === 'string') return { message: error }
	if (error instanceof Error) {
		const code = (error as { code?: unknown }).code
		return { message: error.message, code: typeof code === 'string' ? code : undefined }
	}

	return { message: String(error) }
}

/**
 * The core reports snapshot operations with Debug-style names
 * (`DuplicatedMessage(..)`) and sender-key operations with libsignal's
 * Display text (`duplicate message, ..`), so both spellings are matched.
 */
const PATTERNS: [RegExp, SignalErrorCode][] = [
	[/DuplicatedMessage|duplicate message/, 'DUPLICATE_MESSAGE'],
	[/UntrustedIdentity|untrusted identity/, 'UNTRUSTED_IDENTITY'],
	[/SessionNotFound|no session for|no sender key record|sender key state missing/, 'NO_SESSION'],
	[/InvalidPreKeyId|InvalidSignedPreKeyId|unknown prekey|unknown signed prekey/, 'MISSING_PRE_KEY'],
	[/^session cannot be persisted in the legacy format/, 'LEGACY_FORMAT_UNREPRESENTABLE'],
	[/^snapshot\.(legacyS|s)ession|invalid persisted session|invalid sender key session/, 'INVALID_SESSION'],
	[/^(processBundle failed|bundle)/, 'INVALID_BUNDLE'],
	[/public key|private key|key length/i, 'INVALID_KEY'],
	[
		/BadMac|InvalidMessage|authentication failed|invalid message|invalid protobuf|ProtobufEncoding|too short|ciphertext version|message version|invalid signature|^invalid /i,
		'INVALID_MESSAGE'
	]
]

const classify = (message: string, code: string | undefined): SignalErrorCode => {
	if (code === 'LEGACY_SESSION_IMPORT_LIMIT') return 'LEGACY_SESSION_IMPORT_LIMIT'
	return PATTERNS.find(([pattern]) => pattern.test(message))?.[1] ?? 'PROTOCOL_ERROR'
}

/**
 * Wraps a core rejection in a {@link SignalError}. The core's text is kept as
 * the message so existing logs stay readable; the original is the `cause`.
 */
export const fromCoreError = (error: unknown, fallback?: SignalErrorCode): SignalError => {
	if (error instanceof SignalError) return error
	const { message, code } = describe(error)
	const classified = classify(message, code)
	return new SignalError(classified === 'PROTOCOL_ERROR' && fallback ? fallback : classified, message, {
		cause: error
	})
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
