import * as bridge from 'baileys-core'
import { createCipheriv, createDecipheriv, hkdfSync } from 'crypto'

/**
 * Byte-level message-secret ("addon") crypto: HKDF-SHA256 key derivation and
 * AES-256-GCM, for every `WAUseCaseSecret` addon and for Meta AI bot replies.
 *
 * The work is done by `baileys-core` (Rust, vendored from wacore) when
 * the installed bridge exports it. Older bridges (<= 0.5.5) do not, so the same
 * algorithm is kept here on `node:crypto`. Both paths are checked against the
 * shared known-answer vectors in `packages/core/test/fixtures`.
 */

/** The literal WA Web feeds into the HKDF info for each addon kind. */
export type AddonUseCase =
	| 'Poll Vote'
	| 'Enc Reaction'
	| 'Enc Comment'
	| 'Event Response'
	| 'Event Edit'
	| 'Poll Edit'
	| 'Poll Add Option'
	| 'Message Edit'

/** Who wrote a message, and who wrote the addon to it. */
export type AddonJidPair = {
	/** Who wrote the message. */
	originalSender: string
	/** Who wrote the addon. */
	addonSender: string
}

/** Values to try when decrypting a bot's reply. */
export type BotMessageCandidate = {
	/** The message's ID. */
	msgId: string
	/** Who the bot answered. */
	targetSender: string
	/** The bot. */
	botJid: string
}

/** A decrypted addon. */
export type CandidateDecryptResult = {
	/** The decrypted bytes. */
	plaintext: Uint8Array
	/** Which of the values worked. */
	index: number
}

/**
 * The encryption of poll votes, event answers and other addons, which use the secret of the message they belong
 * to.
 */
export interface MessageSecretCrypto {
	/**
	 * Makes the key of an addon.
	 *
	 * @param messageSecret - the secret of the message
	 * @param stanzaId - the message's ID
	 * @param originalSender - who wrote the message
	 * @param addonSender - who wrote the addon
	 * @param useCase - what kind of addon it is
	 * @returns the key
	 */
	deriveAddonKey(
		messageSecret: Uint8Array,
		stanzaId: string,
		originalSender: string,
		addonSender: string,
		useCase: AddonUseCase
	): Uint8Array
	/**
	 * Encrypts an addon.
	 *
	 * @param plaintext - the addon as a protobuf
	 * @param messageSecret - the secret of the message
	 * @param iv - 12 random bytes
	 * @param stanzaId - the message's ID
	 * @param pair - who wrote the message and the addon
	 * @param useCase - what kind of addon it is
	 * @returns the encrypted bytes
	 */
	encryptAddon(
		plaintext: Uint8Array,
		messageSecret: Uint8Array,
		iv: Uint8Array,
		stanzaId: string,
		pair: AddonJidPair,
		useCase: AddonUseCase
	): Uint8Array
	/** Tries each pair in order, returns the first that authenticates; throws if none does. */
	decryptAddon(
		encPayload: Uint8Array,
		iv: Uint8Array,
		messageSecret: Uint8Array,
		stanzaId: string,
		candidates: AddonJidPair[],
		useCase: AddonUseCase
	): CandidateDecryptResult
	/**
	 * Makes the key of a bot's reply.
	 *
	 * @param messageSecret - the secret of the message it answers
	 * @param candidate - the message, who wrote it, and the bot
	 * @returns the key
	 */
	deriveBotMessageKey(messageSecret: Uint8Array, candidate: BotMessageCandidate): Uint8Array
	/**
	 * Encrypts a message the way bots encrypt their replies.
	 *
	 * @param plaintext - the reply as a protobuf
	 * @param messageSecret - the secret of the message it answers
	 * @param iv - 12 random bytes
	 * @param candidate - the message, who wrote it, and the bot
	 * @returns the encrypted bytes
	 */
	encryptBotMessage(
		plaintext: Uint8Array,
		messageSecret: Uint8Array,
		iv: Uint8Array,
		candidate: BotMessageCandidate
	): Uint8Array
	/** Tries each candidate in order, returns the first that authenticates; throws if none does. */
	decryptBotMessage(
		encPayload: Uint8Array,
		iv: Uint8Array,
		messageSecret: Uint8Array,
		candidates: BotMessageCandidate[]
	): CandidateDecryptResult
}

const GCM_IV_LENGTH = 12
const GCM_TAG_LENGTH = 16
const MESSAGE_SECRET_LENGTH = 32
const BOT_MESSAGE_INFO = 'Bot Message'

/** Only these two bind `stanzaId \0 addonSender` as AAD (WAWebAddonEncryption) */
const AAD_USE_CASES = new Set<AddonUseCase>(['Poll Vote', 'Event Response'])

const assertSecret = (secret: Uint8Array) => {
	if (secret.length !== MESSAGE_SECRET_LENGTH) {
		throw new Error(`invalid messageSecret size: expected ${MESSAGE_SECRET_LENGTH}, got ${secret.length}`)
	}
}

const assertEnvelope = (iv: Uint8Array, payload: Uint8Array) => {
	if (iv.length !== GCM_IV_LENGTH) {
		throw new Error(`invalid IV size: expected ${GCM_IV_LENGTH}, got ${iv.length}`)
	}

	if (payload.length < GCM_TAG_LENGTH) {
		throw new Error(`encrypted payload too short: need at least ${GCM_TAG_LENGTH} bytes, got ${payload.length}`)
	}
}

const hkdf32 = (ikm: Uint8Array, info: string) =>
	new Uint8Array(hkdfSync('sha256', ikm, Buffer.alloc(32), Buffer.from(info), 32))

const gcmSeal = (key: Uint8Array, iv: Uint8Array, aad: string, plaintext: Uint8Array) => {
	const cipher = createCipheriv('aes-256-gcm', key, iv)
	if (aad) cipher.setAAD(Buffer.from(aad))
	return new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]))
}

const gcmOpen = (key: Uint8Array, iv: Uint8Array, aad: string, payload: Uint8Array) => {
	const decipher = createDecipheriv('aes-256-gcm', key, iv)
	decipher.setAuthTag(payload.subarray(payload.length - GCM_TAG_LENGTH))
	if (aad) decipher.setAAD(Buffer.from(aad))
	return new Uint8Array(
		Buffer.concat([decipher.update(payload.subarray(0, payload.length - GCM_TAG_LENGTH)), decipher.final()])
	)
}

const addonAad = (useCase: AddonUseCase, stanzaId: string, addonSender: string) =>
	AAD_USE_CASES.has(useCase) ? `${stanzaId}\u0000${addonSender}` : ''

/** Pure node:crypto implementation, used when the bridge lacks the WASM functions */
export const nodeMessageSecretCrypto: MessageSecretCrypto = {
	deriveAddonKey(messageSecret, stanzaId, originalSender, addonSender, useCase) {
		assertSecret(messageSecret)
		return hkdf32(messageSecret, stanzaId + originalSender + addonSender + useCase)
	},
	encryptAddon(plaintext, messageSecret, iv, stanzaId, { originalSender, addonSender }, useCase) {
		if (iv.length !== GCM_IV_LENGTH) {
			throw new Error(`invalid IV size: expected ${GCM_IV_LENGTH}, got ${iv.length}`)
		}

		const key = this.deriveAddonKey(messageSecret, stanzaId, originalSender, addonSender, useCase)
		return gcmSeal(key, iv, addonAad(useCase, stanzaId, addonSender), plaintext)
	},
	decryptAddon(encPayload, iv, messageSecret, stanzaId, candidates, useCase) {
		assertEnvelope(iv, encPayload)
		assertSecret(messageSecret)
		if (!candidates.length) throw new Error('no JID candidates supplied')
		for (const [index, { originalSender, addonSender }] of candidates.entries()) {
			const key = this.deriveAddonKey(messageSecret, stanzaId, originalSender, addonSender, useCase)
			try {
				return { plaintext: gcmOpen(key, iv, addonAad(useCase, stanzaId, addonSender), encPayload), index }
			} catch {
				// wrong JID pair for this payload, try the next one
			}
		}

		throw new Error('GCM tag verification failed')
	},
	deriveBotMessageKey(messageSecret, { msgId, targetSender, botJid }) {
		assertSecret(messageSecret)
		return hkdf32(hkdf32(messageSecret, BOT_MESSAGE_INFO), msgId + targetSender + botJid)
	},
	encryptBotMessage(plaintext, messageSecret, iv, candidate) {
		if (iv.length !== GCM_IV_LENGTH) {
			throw new Error(`invalid IV size: expected ${GCM_IV_LENGTH}, got ${iv.length}`)
		}

		const key = this.deriveBotMessageKey(messageSecret, candidate)
		return gcmSeal(key, iv, `${candidate.msgId}\u0000${candidate.botJid}`, plaintext)
	},
	decryptBotMessage(encPayload, iv, messageSecret, candidates) {
		assertEnvelope(iv, encPayload)
		assertSecret(messageSecret)
		if (!candidates.length) throw new Error('no JID candidates supplied')
		for (const [index, candidate] of candidates.entries()) {
			const key = this.deriveBotMessageKey(messageSecret, candidate)
			try {
				return { plaintext: gcmOpen(key, iv, `${candidate.msgId}\u0000${candidate.botJid}`, encPayload), index }
			} catch {
				// wrong id or JID for this payload, try the next one
			}
		}

		throw new Error('GCM tag verification failed')
	}
}

/** Shape of the bridge exports added in the core after whatsapp-rust-bridge 0.5.5 */
interface BridgeMessageSecretExports {
	deriveAddonKey(
		messageSecret: Uint8Array,
		stanzaId: string,
		originalSender: string,
		addonSender: string,
		useCase: string
	): Uint8Array
	encryptAddon(
		plaintext: Uint8Array,
		messageSecret: Uint8Array,
		iv: Uint8Array,
		stanzaId: string,
		originalSender: string,
		addonSender: string,
		useCase: string
	): Uint8Array
	decryptAddonWithCandidates(
		encPayload: Uint8Array,
		iv: Uint8Array,
		messageSecret: Uint8Array,
		stanzaId: string,
		useCase: string,
		originalSenders: string[],
		addonSenders: string[]
	): { plaintext: Uint8Array; index: number; free?: () => void }
	deriveBotMessageKey(messageSecret: Uint8Array, msgId: string, targetSender: string, botJid: string): Uint8Array
	encryptBotMessage(
		plaintext: Uint8Array,
		messageSecret: Uint8Array,
		iv: Uint8Array,
		msgId: string,
		targetSender: string,
		botJid: string
	): Uint8Array
	decryptBotMessageWithCandidates(
		encPayload: Uint8Array,
		iv: Uint8Array,
		messageSecret: Uint8Array,
		msgIds: string[],
		targetSenders: string[],
		botJids: string[]
	): { plaintext: Uint8Array; index: number; free?: () => void }
}

const takeResult = (result: { plaintext: Uint8Array; index: number; free?: () => void }): CandidateDecryptResult => {
	try {
		return { plaintext: result.plaintext, index: result.index }
	} finally {
		result.free?.()
	}
}

const makeWasmMessageSecretCrypto = (wasm: BridgeMessageSecretExports): MessageSecretCrypto => ({
	deriveAddonKey: (messageSecret, stanzaId, originalSender, addonSender, useCase) =>
		wasm.deriveAddonKey(messageSecret, stanzaId, originalSender, addonSender, useCase),
	encryptAddon: (plaintext, messageSecret, iv, stanzaId, { originalSender, addonSender }, useCase) =>
		wasm.encryptAddon(plaintext, messageSecret, iv, stanzaId, originalSender, addonSender, useCase),
	decryptAddon: (encPayload, iv, messageSecret, stanzaId, candidates, useCase) =>
		takeResult(
			wasm.decryptAddonWithCandidates(
				encPayload,
				iv,
				messageSecret,
				stanzaId,
				useCase,
				candidates.map(c => c.originalSender),
				candidates.map(c => c.addonSender)
			)
		),
	deriveBotMessageKey: (messageSecret, { msgId, targetSender, botJid }) =>
		wasm.deriveBotMessageKey(messageSecret, msgId, targetSender, botJid),
	encryptBotMessage: (plaintext, messageSecret, iv, { msgId, targetSender, botJid }) =>
		wasm.encryptBotMessage(plaintext, messageSecret, iv, msgId, targetSender, botJid),
	decryptBotMessage: (encPayload, iv, messageSecret, candidates) =>
		takeResult(
			wasm.decryptBotMessageWithCandidates(
				encPayload,
				iv,
				messageSecret,
				candidates.map(c => c.msgId),
				candidates.map(c => c.targetSender),
				candidates.map(c => c.botJid)
			)
		)
})

const bridgeExports = bridge as unknown as Partial<BridgeMessageSecretExports>

const hasBridgeMessageSecret = (exports: Partial<BridgeMessageSecretExports>): exports is BridgeMessageSecretExports =>
	typeof exports.deriveAddonKey === 'function' &&
	typeof exports.encryptAddon === 'function' &&
	typeof exports.decryptAddonWithCandidates === 'function' &&
	typeof exports.deriveBotMessageKey === 'function' &&
	typeof exports.encryptBotMessage === 'function' &&
	typeof exports.decryptBotMessageWithCandidates === 'function'

/** The Rust implementation, or undefined when the installed bridge predates it */
export const wasmMessageSecretCrypto: MessageSecretCrypto | undefined = hasBridgeMessageSecret(bridgeExports)
	? makeWasmMessageSecretCrypto(bridgeExports)
	: undefined

const MAX_BUN_HKDF_INFO_BYTES = 1024
const SURROGATE_RE = /[\ud800-\udfff]/
const KNOWN_USE_CASES = new Set<AddonUseCase>([
	'Poll Vote',
	'Enc Reaction',
	'Enc Comment',
	'Event Response',
	'Event Edit',
	'Poll Edit',
	'Poll Add Option',
	'Message Edit'
])

const isAttached = (v: Uint8Array) => v instanceof Uint8Array && !(v.buffer as { detached?: boolean }).detached
const isSecret = (v: Uint8Array) => isAttached(v) && v.length === MESSAGE_SECRET_LENGTH
const isIv = (v: Uint8Array) => isAttached(v) && v.length === GCM_IV_LENGTH

const isInfo = (...parts: string[]) => {
	let bytes = 0
	for (const p of parts) {
		if (typeof p !== 'string' || SURROGATE_RE.test(p)) return false
		if ((bytes += Buffer.byteLength(p)) > MAX_BUN_HKDF_INFO_BYTES) return false
	}

	return true
}

const isAddon = (id: string, p: AddonJidPair | undefined, u: AddonUseCase) =>
	!!p && KNOWN_USE_CASES.has(u) && isInfo(id, p.originalSender, p.addonSender, u)
const isBot = (c: BotMessageCandidate | undefined) => !!c && isInfo(c.msgId, c.targetSender, c.botJid)
// `every` skips the holes of an array, `from` turns them into `undefined`
const isEvery = <T>(items: T[], check: (item: T | undefined) => boolean) =>
	Array.isArray(items) && items.length > 0 && Array.from(items).every(check)
const pick = (ordinary: boolean, wasm: MessageSecretCrypto) => (ordinary ? nodeMessageSecretCrypto : wasm)

const makeBunMessageSecretCrypto = (wasm: MessageSecretCrypto): MessageSecretCrypto => ({
	deriveAddonKey: (s, id, orig, sender, u) =>
		pick(isSecret(s) && KNOWN_USE_CASES.has(u) && isInfo(id, orig, sender, u), wasm).deriveAddonKey(
			s,
			id,
			orig,
			sender,
			u
		),
	encryptAddon: (pt, s, iv, id, p, u) =>
		pick(isAttached(pt) && isSecret(s) && isIv(iv) && isAddon(id, p, u), wasm).encryptAddon(pt, s, iv, id, p, u),
	decryptAddon: (ct, iv, s, id, cs, u) =>
		pick(
			isAttached(ct) && ct.length >= GCM_TAG_LENGTH && isIv(iv) && isSecret(s) && isEvery(cs, p => isAddon(id, p, u)),
			wasm
		).decryptAddon(ct, iv, s, id, cs, u),
	deriveBotMessageKey: (s, c) => pick(isSecret(s) && isBot(c), wasm).deriveBotMessageKey(s, c),
	encryptBotMessage: (pt, s, iv, c) =>
		pick(isAttached(pt) && isSecret(s) && isIv(iv) && isBot(c), wasm).encryptBotMessage(pt, s, iv, c),
	decryptBotMessage: (ct, iv, s, cs) =>
		pick(
			isAttached(ct) && ct.length >= GCM_TAG_LENGTH && isIv(iv) && isSecret(s) && isEvery(cs, isBot),
			wasm
		).decryptBotMessage(ct, iv, s, cs)
})

/**
 * The implementation in use: `node:crypto` on Bun for ordinary inputs (otherwise
 * Rust), and Rust on other runtimes (or `node:crypto` if the installed
 * `baileys-core` doesn't have it).
 */
export const messageSecretCrypto: MessageSecretCrypto =
	process.versions.bun && wasmMessageSecretCrypto
		? makeBunMessageSecretCrypto(wasmMessageSecretCrypto)
		: (wasmMessageSecretCrypto ?? nodeMessageSecretCrypto)
