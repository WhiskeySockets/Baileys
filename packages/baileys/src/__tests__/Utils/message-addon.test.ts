import { jest } from '@jest/globals'
import { createHash, createHmac, randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import P from 'pino'
import { proto } from 'protococktail'
import { fileURLToPath } from 'url'
import type { BaileysEventEmitter, CacheStore, WAMessage, WAMessageKey } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { buildPollAddOptionMessage } from '../../Utils/group-history'
import {
	buildAddonJidCandidates,
	decryptMessageAddon,
	type MessageAddonDeps,
	type MessageAddonFailureReason,
	type MessageAddonParent,
	SECRET_ENC_TYPE
} from '../../Utils/message-addon'
import {
	type AddonUseCase,
	type MessageSecretCrypto,
	messageSecretCrypto,
	nodeMessageSecretCrypto,
	wasmMessageSecretCrypto
} from '../../Utils/message-secret-crypto'
import type { MessageSecretStore } from '../../Utils/message-secret-store'
import { getAggregateResponsesInEventMessage } from '../../Utils/messages'
import processMessage, {
	cleanMessage,
	decryptEventResponse,
	decryptPollVote,
	isRealMessage
} from '../../Utils/process-message'

type AddonVector = {
	name: string
	useCase: AddonUseCase
	stanzaId: string
	originalSender: string
	addonSender: string
	secret: string
	iv: string
	plaintext: string
	key: string
	aad: string
	ciphertext: string
}

type BotVector = {
	name: string
	msgId: string
	targetSender: string
	botJid: string
	secret: string
	botSecret: string
	iv: string
	plaintext: string
	key: string
	aad: string
	ciphertext: string
	envelope: string
}

const here = dirname(fileURLToPath(import.meta.url))
const kat: { addon: AddonVector[]; bot: BotVector[] } = JSON.parse(
	readFileSync(join(here, '../../../../core/test/fixtures/message-secret-kat.json'), 'utf8')
)

const b = (hex: string) => Buffer.from(hex, 'hex')
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const vector = (name: string) => kat.addon.find(v => v.name === name)!
const botVector = (name: string) => kat.bot.find(v => v.name === name)!

const CREATOR_LID = '100000000000001@lid'
const CREATOR_PN = '15550000001@s.whatsapp.net'
const VOTER_LID = '100000000000002@lid'
const VOTER_PN = '15550000002@s.whatsapp.net'
const ME_PN = '15550000009@s.whatsapp.net'
const ME_LID = '100000000000009@lid'
const GROUP = '120363000000000001@g.us'
const PARENT_ID = '3EB0A1B2C3D4E5F60718'

const silent = P({ level: 'silent' })

const lidMapping = (pairs: [lid: string, pn: string][]) => ({
	getLIDForPN: async (pn: string) => pairs.find(([, p]) => p === pn.replace(/:\d+@/, '@'))?.[0] ?? null,
	getPNForLID: async (lid: string) => pairs.find(([l]) => l === lid.replace(/:\d+@/, '@'))?.[1] ?? null
})

const KNOWN_PAIRS: [string, string][] = [
	[CREATOR_LID, CREATOR_PN],
	[VOTER_LID, VOTER_PN],
	[ME_LID, ME_PN]
]

/** a store that only knows the parent under one exact key */
const storeWith = (stored: WAMessageKey, parent: MessageAddonParent) =>
	jest.fn(async (key: WAMessageKey) =>
		key.id === stored.id && key.remoteJid === stored.remoteJid && (key.participant ?? '') === (stored.participant ?? '')
			? parent
			: undefined
	)

const parentKey: WAMessageKey = { remoteJid: GROUP, fromMe: false, id: PARENT_ID, participant: CREATOR_LID }

const deps = (overrides: Partial<MessageAddonDeps> = {}): MessageAddonDeps => ({
	me: { id: `${ME_PN.split('@')[0]}:3@s.whatsapp.net`, lid: `${ME_LID.split('@')[0]}:3@lid` },
	getParent: storeWith(parentKey, { messageSecret: b(vector('poll-vote-lid').secret) }),
	lidMapping: lidMapping(KNOWN_PAIRS),
	logger: silent,
	...overrides
})

const addonKey = (participant: string, participantAlt?: string, id = 'ADDON_1'): WAMessageKey => ({
	remoteJid: GROUP,
	fromMe: false,
	id,
	participant,
	participantAlt
})

const envelope = (v: AddonVector) => ({ encPayload: b(v.ciphertext), encIv: b(v.iv) })

/** types 4 and 5 are newer than the bundled proto enum */
const secretEnc = (v: AddonVector, type: number, targetMessageKey: WAMessageKey = parentKey): proto.IMessage => ({
	secretEncryptedMessage: {
		targetMessageKey,
		...envelope(v),
		secretEncType: type
	}
})

const backends: [string, MessageSecretCrypto | undefined][] = [
	['node:crypto', nodeMessageSecretCrypto],
	['baileys-core (WASM)', wasmMessageSecretCrypto]
]

describe.each(backends)('message secret crypto: %s', (_, crypto) => {
	const run = crypto ? it : it.skip

	run.each(kat.addon.map(v => [v.name, v] as const))('matches the %s known-answer vector', (_, v) => {
		const pair = { originalSender: v.originalSender, addonSender: v.addonSender }
		expect(hex(crypto!.deriveAddonKey(b(v.secret), v.stanzaId, v.originalSender, v.addonSender, v.useCase))).toBe(v.key)
		expect(hex(crypto!.encryptAddon(b(v.plaintext), b(v.secret), b(v.iv), v.stanzaId, pair, v.useCase))).toBe(
			v.ciphertext
		)
		const opened = crypto!.decryptAddon(b(v.ciphertext), b(v.iv), b(v.secret), v.stanzaId, [pair], v.useCase)
		expect(hex(opened.plaintext)).toBe(v.plaintext)
		expect(opened.index).toBe(0)
	})

	run.each(kat.bot.map(v => [v.name, v] as const))('matches the %s bot known-answer vector', (_, v) => {
		const candidate = { msgId: v.msgId, targetSender: v.targetSender, botJid: v.botJid }
		expect(hex(crypto!.deriveBotMessageKey(b(v.secret), candidate))).toBe(v.key)
		expect(hex(crypto!.encryptBotMessage(b(v.plaintext), b(v.secret), b(v.iv), candidate))).toBe(v.ciphertext)
		expect(hex(crypto!.decryptBotMessage(b(v.ciphertext), b(v.iv), b(v.secret), [candidate]).plaintext)).toBe(
			v.plaintext
		)
	})

	run('throws when no candidate authenticates', () => {
		const v = vector('poll-vote-lid')
		expect(() =>
			crypto!.decryptAddon(
				b(v.ciphertext),
				b(v.iv),
				b(v.secret),
				v.stanzaId,
				[{ originalSender: CREATOR_PN, addonSender: VOTER_PN }],
				v.useCase
			)
		).toThrow()
	})
})

describe('message secret crypto backends agree', () => {
	const run = wasmMessageSecretCrypto ? it : it.skip

	run('on random inputs for every use case', () => {
		const useCases: AddonUseCase[] = [
			'Poll Vote',
			'Enc Reaction',
			'Enc Comment',
			'Event Response',
			'Event Edit',
			'Poll Edit',
			'Poll Add Option',
			'Message Edit'
		]
		for (const useCase of useCases) {
			const secret = randomBytes(32)
			const iv = randomBytes(12)
			const plaintext = randomBytes(1 + (randomBytes(1)[0]! % 200))
			const pair = { originalSender: `${randomBytes(6).toString('hex')}@lid`, addonSender: VOTER_PN }
			const id = randomBytes(10).toString('hex').toUpperCase()
			const fromNode = nodeMessageSecretCrypto.encryptAddon(plaintext, secret, iv, id, pair, useCase)
			const fromWasm = wasmMessageSecretCrypto!.encryptAddon(plaintext, secret, iv, id, pair, useCase)
			expect(hex(fromWasm)).toBe(hex(fromNode))
		}
	})

	it('works when destructured and matches the core on unusual inputs', () => {
		if (!process.versions.bun) {
			expect(messageSecretCrypto).toBe(wasmMessageSecretCrypto ?? nodeMessageSecretCrypto)
		}

		const { deriveAddonKey, encryptAddon, decryptAddon, deriveBotMessageKey, encryptBotMessage, decryptBotMessage } =
			messageSecretCrypto
		const secret = randomBytes(32)
		const iv = randomBytes(12)
		const plaintext = randomBytes(48)
		const pair = { originalSender: CREATOR_LID, addonSender: VOTER_LID }
		const bot = { msgId: PARENT_ID, targetSender: CREATOR_LID, botJid: '13135550002@s.whatsapp.net' }

		const addonKey = deriveAddonKey(secret, PARENT_ID, pair.originalSender, pair.addonSender, 'Poll Vote')
		expect(addonKey.constructor).toBe(Uint8Array)
		expect(addonKey.buffer.byteLength).toBe(32)
		const addonCt = encryptAddon(plaintext, secret, iv, PARENT_ID, pair, 'Poll Vote')
		expect(decryptAddon(addonCt, iv, secret, PARENT_ID, [pair], 'Poll Vote')).toEqual({ plaintext, index: 0 })

		const botKey = deriveBotMessageKey(secret, bot)
		expect(botKey.constructor).toBe(Uint8Array)
		expect(botKey.buffer.byteLength).toBe(32)
		const botCt = encryptBotMessage(plaintext, secret, iv, bot)
		expect(decryptBotMessage(botCt, iv, secret, [bot])).toEqual({ plaintext, index: 0 })

		if (!wasmMessageSecretCrypto) return

		// Oversized HKDF info (> 1,024 bytes), directly and ahead of a valid candidate.
		const huge = 'a'.repeat(1200)
		const hugePair = { originalSender: huge, addonSender: VOTER_LID }
		expect(hex(deriveAddonKey(secret, PARENT_ID, huge, VOTER_LID, 'Poll Vote'))).toBe(
			hex(wasmMessageSecretCrypto.deriveAddonKey(secret, PARENT_ID, huge, VOTER_LID, 'Poll Vote'))
		)
		expect(hex(encryptAddon(plaintext, secret, iv, PARENT_ID, hugePair, 'Poll Vote'))).toBe(
			hex(wasmMessageSecretCrypto.encryptAddon(plaintext, secret, iv, PARENT_ID, hugePair, 'Poll Vote'))
		)
		expect(decryptAddon(addonCt, iv, secret, PARENT_ID, [hugePair, pair], 'Poll Vote')).toEqual({ plaintext, index: 1 })

		const hugeBot = { msgId: huge, targetSender: CREATOR_LID, botJid: bot.botJid }
		expect(hex(deriveBotMessageKey(secret, hugeBot))).toBe(
			hex(wasmMessageSecretCrypto.deriveBotMessageKey(secret, hugeBot))
		)
		expect(hex(encryptBotMessage(plaintext, secret, iv, hugeBot))).toBe(
			hex(wasmMessageSecretCrypto.encryptBotMessage(plaintext, secret, iv, hugeBot))
		)
		expect(decryptBotMessage(botCt, iv, secret, [hugeBot, bot])).toEqual({ plaintext, index: 1 })

		// A list with a hole is refused, as the core does, even when another candidate would fit.
		const withHole = <T>(candidate: T) => Object.assign(new Array<T>(2), { 0: candidate })
		expect(() => decryptAddon(addonCt, iv, secret, PARENT_ID, withHole(pair), 'Poll Vote')).toThrow()
		expect(() => decryptBotMessage(botCt, iv, secret, withHole(bot))).toThrow()

		// Detached buffers throw TypeError via the core.
		const detached = (len: number) => {
			const arr = new Uint8Array(len)
			structuredClone(arr.buffer, { transfer: [arr.buffer] })
			return arr
		}

		const expectTypeError = (fn: () => unknown) => {
			try {
				fn()
				throw new Error('expected TypeError')
			} catch (error) {
				expect((error as { name?: string })?.name).toBe('TypeError')
			}
		}

		expectTypeError(() => deriveAddonKey(detached(32), PARENT_ID, pair.originalSender, pair.addonSender, 'Poll Vote'))
		expectTypeError(() => encryptAddon(detached(16), secret, iv, PARENT_ID, pair, 'Poll Vote'))
		expectTypeError(() => decryptAddon(addonCt, detached(12), secret, PARENT_ID, [pair], 'Poll Vote'))
		expectTypeError(() => deriveBotMessageKey(detached(32), bot))

		// Unknown use cases throw via the core.
		const badUseCase = 'Report Token' as AddonUseCase
		expect(() => deriveAddonKey(secret, PARENT_ID, pair.originalSender, pair.addonSender, badUseCase)).toThrow(
			/unknown addon use case/
		)
		expect(() => encryptAddon(plaintext, secret, iv, PARENT_ID, pair, badUseCase)).toThrow(/unknown addon use case/)
		expect(() => decryptAddon(addonCt, iv, secret, PARENT_ID, [pair], badUseCase)).toThrow(/unknown addon use case/)

		// Surrogate characters across neighboring fields match the core byte-for-byte.
		const surId = 'stanza\ud800'
		const surPair = { originalSender: '\udc00orig\ud800', addonSender: '\udc00addon' }
		const surBot = { msgId: 'msg\ud800', targetSender: '\udc00target\ud800', botJid: '\udc00bot' }
		expect(hex(deriveAddonKey(secret, surId, surPair.originalSender, surPair.addonSender, 'Enc Comment'))).toBe(
			hex(
				wasmMessageSecretCrypto.deriveAddonKey(
					secret,
					surId,
					surPair.originalSender,
					surPair.addonSender,
					'Enc Comment'
				)
			)
		)
		expect(hex(encryptAddon(plaintext, secret, iv, surId, surPair, 'Poll Vote'))).toBe(
			hex(wasmMessageSecretCrypto.encryptAddon(plaintext, secret, iv, surId, surPair, 'Poll Vote'))
		)
		expect(hex(deriveBotMessageKey(secret, surBot))).toBe(
			hex(wasmMessageSecretCrypto.deriveBotMessageKey(secret, surBot))
		)
		expect(hex(encryptBotMessage(plaintext, secret, iv, surBot))).toBe(
			hex(wasmMessageSecretCrypto.encryptBotMessage(plaintext, secret, iv, surBot))
		)
	})
})

describe('legacy poll vote and event response helpers', () => {
	it('decryptPollVote still opens a vote', () => {
		const v = vector('poll-vote-lid')
		const vote = decryptPollVote(envelope(v), {
			pollCreatorJid: v.originalSender,
			pollMsgId: v.stanzaId,
			pollEncKey: b(v.secret),
			voterJid: v.addonSender
		})
		expect(hex(vote.selectedOptions[0]!)).toBe(createHash('sha256').update('Yes').digest('hex'))
	})

	it('decryptEventResponse still opens a response', () => {
		const v = vector('event-response')
		const response = decryptEventResponse(envelope(v), {
			eventCreatorJid: v.originalSender,
			eventMsgId: v.stanzaId,
			eventEncKey: b(v.secret),
			responderJid: v.addonSender
		})
		expect(response.response).toBe(proto.Message.EventResponseMessage.EventResponseType.GOING)
	})

	it("the HMAC derivation Baileys used before equals the vectors' HKDF key", () => {
		const v = vector('poll-vote-lid')
		const prk = createHmac('sha256', Buffer.alloc(32)).update(b(v.secret)).digest()
		const info = Buffer.concat([
			Buffer.from(v.stanzaId + v.originalSender + v.addonSender + v.useCase),
			Buffer.from([1])
		])
		expect(createHmac('sha256', prk).update(info).digest('hex')).toBe(v.key)
	})
})

describe('buildAddonJidCandidates', () => {
	it("follows WA Web's order: LID/LID, PN/PN, as stored, then mixed", () => {
		const pairs = buildAddonJidCandidates(
			{ stored: CREATOR_PN, pn: CREATOR_PN, lid: CREATOR_LID },
			{ stored: VOTER_LID, pn: VOTER_PN, lid: VOTER_LID }
		)
		expect(pairs.slice(0, 4)).toEqual([
			{ originalSender: CREATOR_LID, addonSender: VOTER_LID },
			{ originalSender: CREATOR_PN, addonSender: VOTER_PN },
			{ originalSender: CREATOR_PN, addonSender: VOTER_LID },
			{ originalSender: CREATOR_LID, addonSender: VOTER_PN }
		])
		expect(pairs).toHaveLength(4)
	})

	it('skips forms it could not resolve and keeps bot JIDs as they are', () => {
		expect(buildAddonJidCandidates({ stored: '867051314767696@bot' }, { stored: VOTER_LID, lid: VOTER_LID })).toEqual([
			{ originalSender: '867051314767696@bot', addonSender: VOTER_LID }
		])
	})
})

describe('decryptMessageAddon', () => {
	it('decrypts a poll vote under LID/LID and reports the pair', async () => {
		const v = vector('poll-vote-lid')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID, VOTER_PN),
				message: { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v), senderTimestampMs: 5 } }
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, kind: 'pollVote', usedJids: { original: CREATOR_LID, addon: VOTER_LID } })
		if (result.ok && result.kind === 'pollVote') {
			expect(hex(result.message.selectedOptions![0]!)).toBe(createHash('sha256').update('Yes').digest('hex'))
		}
	})

	it('falls back to PN/PN when the voter encrypted with phone numbers', async () => {
		const v = vector('poll-vote-pn')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID, VOTER_PN),
				message: { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v) } }
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, usedJids: { original: CREATOR_PN, addon: VOTER_PN } })
	})

	it('uses the parent id for the key, not the addon id', async () => {
		const v = vector('enc-reaction')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID, VOTER_PN, 'SOME_OTHER_ID'),
				message: { encReactionMessage: { targetMessageKey: parentKey, ...envelope(v) } }
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, kind: 'encReaction', message: { text: '\u{1F44D}' } })
	})

	it('decrypts an encrypted comment', async () => {
		const v = vector('enc-comment')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: { encCommentMessage: { targetMessageKey: parentKey, ...envelope(v) } }
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, kind: 'encComment', message: { conversation: 'nice post' } })
		if (result.ok && result.kind === 'encComment') {
			// the comment keeps its own secret when it has one
			expect(hex(result.message.messageContextInfo!.messageSecret!)).toBe(hex(Buffer.from(range(0x80, 32))))
		}
	})

	it("gives a comment without its own secret the envelope's secret", async () => {
		const secret = b(vector('enc-comment').secret)
		const iv = randomBytes(12)
		const encPayload = nodeMessageSecretCrypto.encryptAddon(
			proto.Message.encode({ conversation: 'no secret inside' }).finish(),
			secret,
			iv,
			PARENT_ID,
			{ originalSender: CREATOR_LID, addonSender: VOTER_LID },
			'Enc Comment'
		)
		const outerSecret = randomBytes(32)
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: {
					encCommentMessage: { targetMessageKey: parentKey, encPayload, encIv: iv },
					messageContextInfo: { messageSecret: outerSecret }
				}
			},
			deps()
		)
		expect(result.ok && result.kind === 'encComment' && hex(result.message.messageContextInfo!.messageSecret!)).toBe(
			hex(outerSecret)
		)
	})

	it('decrypts an event response', async () => {
		const v = vector('event-response')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: { encEventResponseMessage: { eventCreationMessageKey: parentKey, ...envelope(v) } }
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, kind: 'eventResponse', message: { response: 1 } })
	})

	it.each([
		['event-edit', 1, 'eventEdit'],
		['message-edit', 2, 'messageEdit'],
		['poll-edit', 4, 'pollEdit']
	] as const)('decrypts secretEncryptedMessage %s (type %d)', async (name, secretEncType, kind) => {
		const v = vector(name)
		const result = await decryptMessageAddon(
			{
				key: addonKey(CREATOR_LID, CREATOR_PN),
				message: secretEnc(v, secretEncType)
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, kind })
		if (result.ok && 'message' in result) {
			expect((result.message as proto.IMessage).protocolMessage?.key?.id).toBe(PARENT_ID)
		}
	})

	it('decrypts a poll add-option (type 5)', async () => {
		const v = vector('poll-add-option')
		// the KAT vector plaintext is an opaque conversation, not a
		// pollAddOptionMessage, so seal a valid add-option payload instead
		const message = buildPollAddOptionMessage(parentKey, 'Friday', b(v.secret), CREATOR_LID, VOTER_LID)
		const result = await decryptMessageAddon({ key: addonKey(VOTER_LID), message }, deps())
		expect(result).toMatchObject({
			ok: true,
			kind: 'pollAddOption',
			message: { pollAddOptionMessage: { addOption: { optionName: 'Friday' } } }
		})
	})

	it('rejects a poll add-option payload without pollAddOptionMessage', async () => {
		const v = vector('poll-add-option')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: secretEnc(v, 5)
			},
			deps()
		)
		expect(result).toMatchObject({ ok: false, reason: 'invalid-payload', kind: 'pollAddOption' })
	})

	it.each([
		['missing poll key id', { pollCreationMessageKey: { remoteJid: GROUP }, addOption: { optionName: 'Friday' } }],
		[
			'mismatched poll key id',
			{ pollCreationMessageKey: { ...parentKey, id: 'OTHER' }, addOption: { optionName: 'Friday' } }
		],
		[
			'mismatched group remoteJid',
			{
				pollCreationMessageKey: { ...parentKey, remoteJid: '120363999999999999@g.us' },
				addOption: { optionName: 'Friday' }
			}
		],
		['empty optionName', { pollCreationMessageKey: parentKey, addOption: { optionName: '' } }],
		['optionName over 2500 chars', { pollCreationMessageKey: parentKey, addOption: { optionName: 'x'.repeat(2501) } }]
	])('rejects a poll add-option with %s', async (_, pollAddOptionMessage) => {
		const v = vector('poll-add-option')
		const iv = Buffer.alloc(12, 3)
		const plaintext = proto.Message.encode({ pollAddOptionMessage }).finish()
		const encPayload = messageSecretCrypto.encryptAddon(
			plaintext,
			b(v.secret),
			iv,
			PARENT_ID,
			{ originalSender: CREATOR_LID, addonSender: VOTER_LID },
			'Poll Add Option'
		)
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: {
					secretEncryptedMessage: {
						targetMessageKey: parentKey,
						secretEncType: SECRET_ENC_TYPE.POLL_ADD_OPTION as proto.Message.SecretEncryptedMessage.SecretEncType,
						encPayload,
						encIv: iv
					}
				}
			},
			deps()
		)
		expect(result).toMatchObject({ ok: false, reason: 'invalid-payload', kind: 'pollAddOption' })
	})

	it('decrypts an edit encrypted with one LID and one PN', async () => {
		const v = vector('message-edit-mixed')
		const result = await decryptMessageAddon(
			{
				key: addonKey(CREATOR_PN),
				message: secretEnc(v, 2)
			},
			deps()
		)
		expect(result).toMatchObject({ ok: true, usedJids: { original: CREATOR_LID, addon: CREATOR_PN } })
	})

	it('rejects an edit from someone other than the parent author', async () => {
		const v = vector('message-edit')
		const getParent = jest.fn(async () => ({ messageSecret: b(v.secret) }))
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID, VOTER_PN),
				message: secretEnc(v, 2)
			},
			deps({ getParent })
		)
		expect(result).toMatchObject({ ok: false, reason: 'sender-mismatch', kind: 'messageEdit' })
		expect(getParent).not.toHaveBeenCalled()
	})

	it('enforces the edit window when the parent time is known', async () => {
		const v = vector('message-edit')
		const input = {
			key: addonKey(CREATOR_LID),
			message: secretEnc(v, 2)
		}
		const parent = (timestampS: number) => deps({ getParent: async () => ({ messageSecret: b(v.secret), timestampS }) })
		expect(await decryptMessageAddon({ ...input, messageTimestamp: 1000 + 1200 }, parent(1000))).toMatchObject({
			ok: false,
			reason: 'outside-edit-window'
		})
		expect(await decryptMessageAddon({ ...input, messageTimestamp: 1000 + 60 }, parent(1000))).toMatchObject({
			ok: true
		})
	})

	it('finds the parent under its LID/PN alternate key', async () => {
		const v = vector('poll-vote-lid')
		const getParent = storeWith({ ...parentKey, participant: CREATOR_PN }, { messageSecret: b(v.secret) })
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v) } }
			},
			deps({ getParent })
		)
		expect(result.ok).toBe(true)
		expect(getParent).toHaveBeenCalledTimes(2)
		expect(getParent.mock.calls[1]![0].participant).toBe(CREATOR_PN)
	})

	it('accepts a secret a JSON store returned as base64', async () => {
		const v = vector('poll-vote-lid')
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v) } }
			},
			deps({ getParent: async () => ({ messageSecret: b(v.secret).toString('base64') }) })
		)
		expect(result.ok).toBe(true)
	})

	it('decrypts a vote on my own poll', async () => {
		const v = vector('poll-vote-lid')
		// re-seal the vector's plaintext with me as the poll author
		const iv = randomBytes(12)
		const encPayload = nodeMessageSecretCrypto.encryptAddon(
			b(v.plaintext),
			b(v.secret),
			iv,
			PARENT_ID,
			{ originalSender: ME_LID, addonSender: VOTER_LID },
			'Poll Vote'
		)
		const myPoll: WAMessageKey = { remoteJid: GROUP, fromMe: true, id: PARENT_ID }
		const result = await decryptMessageAddon(
			{
				key: addonKey(VOTER_LID),
				message: { pollUpdateMessage: { pollCreationMessageKey: myPoll, vote: { encPayload, encIv: iv } } }
			},
			deps({ getParent: async key => (key.fromMe ? { messageSecret: b(v.secret) } : undefined) })
		)
		expect(result).toMatchObject({ ok: true, usedJids: { original: ME_LID, addon: VOTER_LID } })
	})

	describe('failures', () => {
		const v = vector('poll-vote-lid')
		const vote = { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v) } }

		const cases: [MessageAddonFailureReason, MessageAddonDeps['getParent']][] = [
			['parent-missing', async () => undefined],
			['secret-missing', async () => ({ messageSecret: null })],
			['secret-bad-length', async () => ({ messageSecret: Buffer.alloc(16, 1) })],
			['decrypt-failed', async () => ({ messageSecret: Buffer.alloc(32, 9) })]
		]
		it.each(cases)('%s', async (reason, getParent) => {
			const result = await decryptMessageAddon({ key: addonKey(VOTER_LID), message: vote }, deps({ getParent }))
			expect(result).toMatchObject({ ok: false, reason, kind: 'pollVote' })
		})

		it('parent-missing when the store throws', async () => {
			const result = await decryptMessageAddon(
				{ key: addonKey(VOTER_LID), message: vote },
				deps({
					getParent: async () => {
						throw new Error('store offline')
					}
				})
			)
			expect(result).toMatchObject({ ok: false, reason: 'parent-missing' })
		})

		it('not-addon', async () => {
			expect(await decryptMessageAddon({ key: addonKey(VOTER_LID), message: { conversation: 'hi' } }, deps())).toEqual(
				expect.objectContaining({ ok: false, reason: 'not-addon' })
			)
		})

		it('invalid-envelope for a short IV', async () => {
			const result = await decryptMessageAddon(
				{
					key: addonKey(VOTER_LID),
					message: {
						pollUpdateMessage: {
							pollCreationMessageKey: parentKey,
							vote: { encPayload: b(v.ciphertext), encIv: Buffer.alloc(8) }
						}
					}
				},
				deps()
			)
			expect(result).toMatchObject({ ok: false, reason: 'invalid-envelope' })
		})

		it('treats SecretEncType MESSAGE_SCHEDULE as not an addon', async () => {
			const result = await decryptMessageAddon(
				{
					key: addonKey(VOTER_LID),
					message: secretEnc(v, 3)
				},
				deps()
			)
			expect(result).toMatchObject({ ok: false, reason: 'not-addon' })
		})
	})
})

describe('decryptMessageAddon: Meta AI msmsg', () => {
	const BOT = '867051314767696@bot'
	const OUTBOUND_ID = 'OUTBOUND_TO_BOT_1'
	const meAsCreator = (getParent: MessageAddonDeps['getParent']) =>
		deps({ me: { id: `${CREATOR_PN.split('@')[0]}:2@s.whatsapp.net`, lid: CREATOR_LID }, getParent })
	const storedOutbound = (secret: string) =>
		jest.fn(async (key: WAMessageKey) =>
			key.id === OUTBOUND_ID && key.remoteJid === BOT && key.fromMe ? { messageSecret: b(secret) } : undefined
		)

	it('decrypts a reply keyed on the PN in <meta target_sender_jid>', async () => {
		const v = botVector('bot-reply-pn')
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: v.msgId },
				bot: { ciphertext: b(v.envelope), author: BOT, targetId: OUTBOUND_ID, targetSenderJid: CREATOR_PN }
			},
			meAsCreator(storedOutbound(v.secret))
		)
		expect(result).toMatchObject({
			ok: true,
			kind: 'botMessage',
			message: { conversation: 'hello from the bot' },
			targetKey: { remoteJid: BOT, id: OUTBOUND_ID, fromMe: true },
			usedJids: { original: CREATOR_PN, addon: BOT }
		})
	})

	it('defaults the target sender to our LID for @bot authors', async () => {
		const v = botVector('bot-reply-lid')
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: v.msgId },
				bot: { ciphertext: b(v.envelope), author: `${BOT.split('@')[0]}:0@bot`, targetId: OUTBOUND_ID }
			},
			meAsCreator(storedOutbound(v.secret))
		)
		expect(result).toMatchObject({ ok: true, usedJids: { original: CREATOR_LID } })
	})

	it('uses <bot edit_target_id> first for inner/last edits', async () => {
		const v = botVector('bot-reply-pn')
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: 'EDIT_STANZA_ID' },
				bot: {
					ciphertext: b(v.envelope),
					author: BOT,
					targetId: OUTBOUND_ID,
					targetSenderJid: CREATOR_PN,
					editTargetId: v.msgId,
					editType: 'last'
				}
			},
			meAsCreator(storedOutbound(v.secret))
		)
		expect(result.ok).toBe(true)
	})

	it('fails with parent-missing when we do not have the message sent to the bot', async () => {
		const v = botVector('bot-reply-pn')
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: v.msgId },
				bot: { ciphertext: b(v.envelope), author: BOT, targetId: OUTBOUND_ID, targetSenderJid: CREATOR_PN }
			},
			meAsCreator(async () => undefined)
		)
		expect(result).toMatchObject({ ok: false, reason: 'parent-missing', kind: 'botMessage' })
	})

	it('fails with decrypt-failed under the wrong secret', async () => {
		const v = botVector('bot-reply-pn')
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: v.msgId },
				bot: { ciphertext: b(v.envelope), author: BOT, targetId: OUTBOUND_ID, targetSenderJid: CREATOR_PN }
			},
			meAsCreator(async () => ({ messageSecret: Buffer.alloc(32, 7) }))
		)
		expect(result).toMatchObject({ ok: false, reason: 'decrypt-failed' })
	})

	it('rejects msmsg from a non-bot sender without looking up any secret', async () => {
		const v = botVector('bot-reply-pn')
		const getParent = jest.fn(storedOutbound(v.secret))
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: '15550008888@s.whatsapp.net', fromMe: false, id: v.msgId },
				bot: {
					ciphertext: b(v.envelope),
					author: '15550008888@s.whatsapp.net',
					targetId: OUTBOUND_ID,
					targetSenderJid: CREATOR_PN
				}
			},
			meAsCreator(getParent)
		)
		expect(result).toMatchObject({ ok: false, reason: 'invalid-envelope', kind: 'botMessage' })
		expect(getParent).not.toHaveBeenCalled()
	})

	it('accepts a target_sender_jid given as our hosted LID', async () => {
		const v = botVector('bot-reply-lid')
		const hostedLid = `${CREATOR_LID.split('@')[0]}:99@hosted.lid`
		const result = await decryptMessageAddon(
			{
				key: { remoteJid: BOT, fromMe: false, id: v.msgId },
				bot: { ciphertext: b(v.envelope), author: BOT, targetId: OUTBOUND_ID, targetSenderJid: hostedLid }
			},
			meAsCreator(storedOutbound(v.secret))
		)
		expect(result).toMatchObject({
			ok: true,
			kind: 'botMessage',
			message: { conversation: 'lid bot reply' },
			targetKey: { remoteJid: BOT, id: OUTBOUND_ID, fromMe: true }
		})
	})
})

describe('cleanMessage', () => {
	it('moves addon parent keys into our perspective like reactions and polls', () => {
		const v = vector('enc-reaction')
		const msg: WAMessage = {
			key: { remoteJid: '15550000002@s.whatsapp.net', fromMe: false, id: 'R1' },
			message: {
				encReactionMessage: {
					targetMessageKey: { remoteJid: ME_PN, fromMe: false, id: PARENT_ID },
					...envelope(v)
				}
			}
		}
		cleanMessage(msg, ME_PN, ME_LID)
		expect(msg.message!.encReactionMessage!.targetMessageKey).toMatchObject({
			remoteJid: '15550000002@s.whatsapp.net',
			fromMe: true,
			id: PARENT_ID
		})
	})
})

describe('processMessage emits decrypted addons', () => {
	const run = async (
		message: WAMessage,
		getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>,
		messageSecretStore?: MessageSecretStore,
		processedMessageCache?: CacheStore
	) => {
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const events: Record<string, unknown[]> = {}
		for (const name of ['messages.update', 'messages.reaction', 'messages.upsert', 'chats.update'] as const) {
			ev.on(name, (data: unknown) => (events[name] ??= []).push(data))
		}

		await processMessage(message, {
			shouldProcessHistoryMsg: false,
			ev,
			creds: { ...initAuthCreds(), me: { id: `${ME_PN.split('@')[0]}:4@s.whatsapp.net`, lid: ME_LID, name: 'me' } },
			keyStore: {} as never,
			signalRepository: { lidMapping: lidMapping(KNOWN_PAIRS) } as never,
			logger: silent,
			options: {},
			getMessage,
			messageSecretStore,
			processedMessageCache
		})
		return events
	}

	const parentStore = (secretHex: string) => async (key: WAMessageKey) =>
		key.id === PARENT_ID
			? { pollCreationMessageV3: { name: 'p' }, messageContextInfo: { messageSecret: b(secretHex) } }
			: undefined

	const inbound = (participant: string, message: proto.IMessage): WAMessage => ({
		key: addonKey(participant),
		message,
		messageTimestamp: 1764806400
	})

	it('a poll vote as messages.update pollUpdates', async () => {
		const v = vector('poll-vote-lid')
		const events = await run(
			inbound(VOTER_LID, {
				pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v), senderTimestampMs: 42 }
			}),
			parentStore(v.secret)
		)
		const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
		expect(update.key.id).toBe(PARENT_ID)
		expect(update.update.pollUpdates![0]).toMatchObject({
			senderTimestampMs: 42,
			pollUpdateMessageKey: { id: 'ADDON_1' }
		})
	})

	it('an encrypted reaction as messages.reaction', async () => {
		const v = vector('enc-reaction')
		const events = await run(
			inbound(VOTER_LID, { encReactionMessage: { targetMessageKey: parentKey, ...envelope(v) } }),
			parentStore(v.secret)
		)
		expect(events['messages.reaction']).toEqual([
			[
				expect.objectContaining({
					key: parentKey,
					reaction: expect.objectContaining({ text: '\u{1F44D}', key: expect.objectContaining({ id: 'ADDON_1' }) })
				})
			]
		])
	})

	it('a message edit as messages.update editedMessage on the parent id', async () => {
		const v = vector('message-edit')
		const events = await run(
			inbound(CREATOR_LID, {
				secretEncryptedMessage: { targetMessageKey: parentKey, ...envelope(v), secretEncType: 2 }
			}),
			parentStore(v.secret)
		)
		const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
		expect(update.key.id).toBe(PARENT_ID)
		expect(update.update.message?.editedMessage?.message?.conversation).toBe('edited text')
	})

	it('an encrypted comment as messages.upsert with its parent key', async () => {
		const v = vector('enc-comment')
		const events = await run(
			inbound(VOTER_LID, { encCommentMessage: { targetMessageKey: parentKey, ...envelope(v) } }),
			parentStore(v.secret)
		)
		const [upsert] = events['messages.upsert'] as [{ messages: WAMessage[]; type: string }]
		expect(upsert.type).toBe('notify')
		expect(upsert.messages[0]!.message?.conversation).toBe('nice post')
		expect(upsert.messages[0]!.commentMetadata?.commentParentKey?.id).toBe(PARENT_ID)
	})

	it("stores the secret inside a decrypted comment under the comment's key", async () => {
		const v = vector('enc-comment')
		const rememberMessages = jest.fn()
		const store = { get: async () => undefined, rememberMessages, remember: jest.fn() } as unknown as MessageSecretStore
		await run(
			inbound(VOTER_LID, { encCommentMessage: { targetMessageKey: parentKey, ...envelope(v) } }),
			parentStore(v.secret),
			store
		)
		const stored = rememberMessages.mock.calls.flatMap(([msgs]) => [...(msgs as WAMessage[])])
		const comment = stored.find(m => m.message?.conversation === 'nice post')
		expect(comment?.key.id).toBe('ADDON_1')
		expect(hex(comment!.message!.messageContextInfo!.messageSecret!)).toBe(hex(Buffer.from(range(0x80, 32))))
	})

	it('an event response as messages.update eventResponses', async () => {
		const v = vector('event-response')
		const events = await run(
			inbound(VOTER_LID, { encEventResponseMessage: { eventCreationMessageKey: parentKey, ...envelope(v) } }),
			parentStore(v.secret)
		)
		const [[update]] = events['messages.update'] as [[{ update: WAMessage }]]
		expect(update.update.eventResponses).toHaveLength(1)
	})

	it('an event response that getAggregateResponsesInEventMessage counts', async () => {
		const v = vector('event-response')
		const events = await run(
			inbound(VOTER_LID, { encEventResponseMessage: { eventCreationMessageKey: parentKey, ...envelope(v) } }),
			parentStore(v.secret)
		)
		const [[update]] = events['messages.update'] as [[{ update: WAMessage }]]
		const aggregate = getAggregateResponsesInEventMessage(update.update)
		expect(aggregate).toEqual([
			{ response: 'GOING', responders: [VOTER_LID] },
			{ response: 'NOT_GOING', responders: [] },
			{ response: 'MAYBE', responders: [] }
		])
	})

	it('nothing when the parent is unknown', async () => {
		const v = vector('poll-vote-lid')
		const events = await run(
			inbound(VOTER_LID, { pollUpdateMessage: { pollCreationMessageKey: parentKey, vote: envelope(v) } }),
			async () => undefined
		)
		expect(events['messages.update']).toBeUndefined()
	})

	describe('poll add-option', () => {
		const secret = b(vector('poll-add-option').secret)
		const addOptionMsg = (adder = VOTER_LID, optionName = 'Tacos') =>
			inbound(adder, buildPollAddOptionMessage(parentKey, optionName, secret, CREATOR_LID, adder))

		it('is excluded from isRealMessage so it does not increment chat unread counts', () => {
			expect(isRealMessage(addOptionMsg())).toBe(false)
		})

		it('emits messages.update with pollAddOption when parent allows additions', async () => {
			const events = await run(addOptionMsg(), async key =>
				key.id === PARENT_ID
					? {
							pollCreationMessageV6: { name: 'Lunch?', allowAddOption: true },
							messageContextInfo: { messageSecret: secret }
						}
					: undefined
			)
			const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
			expect(update.key).toEqual(parentKey)
			expect(update.update.pollAddOption).toEqual({
				pollCreationMessageKey: parentKey,
				addOption: { optionName: 'Tacos', optionHash: undefined, optionDatetime: undefined },
				metadata: undefined
			})
			expect(events['chats.update']).toBeUndefined()
		})

		it('drops non-creator addition when parent poll does not allow additions (including under alternate key)', async () => {
			const events = await run(addOptionMsg(), async key =>
				key.id === PARENT_ID && key.participant === CREATOR_PN
					? {
							pollCreationMessageV3: { name: 'Lunch?' },
							messageContextInfo: { messageSecret: secret }
						}
					: undefined
			)
			expect(events['messages.update']).toBeUndefined()
		})

		it('allows the poll creator to add an option even when allowAddOption is not set', async () => {
			const events = await run(addOptionMsg(CREATOR_LID, 'Ramen'), async key =>
				key.id === PARENT_ID
					? {
							pollCreationMessageV3: { name: 'Lunch?' },
							messageContextInfo: { messageSecret: secret }
						}
					: undefined
			)
			const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
			expect(update.update.pollAddOption?.addOption?.optionName).toBe('Ramen')
		})

		it('recognizes the creator from the alternate address on the message when no mapping is stored', async () => {
			const creatorLid = '900000000001@lid'
			const creatorPn = '900000000002@s.whatsapp.net'
			const pollKey = { ...parentKey, participant: creatorLid }
			const msg = inbound(creatorPn, buildPollAddOptionMessage(pollKey, 'Ramen', secret, creatorLid, creatorPn))
			msg.key.participantAlt = creatorLid
			const events = await run(msg, async key =>
				key.id === PARENT_ID
					? { pollCreationMessageV3: { name: 'Lunch?' }, messageContextInfo: { messageSecret: secret } }
					: undefined
			)
			const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
			expect(update.update.pollAddOption?.addOption?.optionName).toBe('Ramen')
		})

		it('drops an addition when the stored parent is not a poll', async () => {
			const events = await run(addOptionMsg(CREATOR_LID), async key =>
				key.id === PARENT_ID ? { conversation: 'not a poll', messageContextInfo: { messageSecret: secret } } : undefined
			)
			expect(events['messages.update']).toBeUndefined()
		})

		it('emits when only the secret store knows the parent', async () => {
			const store = {
				get: async () => ({ messageSecret: secret }),
				rememberMessages: jest.fn(),
				remember: jest.fn()
			} as unknown as MessageSecretStore
			const events = await run(addOptionMsg(), async () => undefined, store)
			const [[update]] = events['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
			expect(update.update.pollAddOption?.addOption?.optionName).toBe('Tacos')
		})

		it('rolls back idempotency marker on missing parent and succeeds on redelivery without unread inflation', async () => {
			const map = new Map<string, unknown>()
			const cache: CacheStore = {
				get: <T>(k: string) => map.get(k) as T | undefined,
				set: (k: string, v: unknown) => void map.set(k, v),
				del: (k: string) => void map.delete(k),
				flushAll: () => map.clear()
			}

			// First attempt before parent lands: skipped, marker rolled back, no chats.update
			const first = await run(addOptionMsg(), async () => undefined, undefined, cache)
			expect(first['messages.update']).toBeUndefined()
			expect(first['chats.update']).toBeUndefined()
			expect(map.size).toBe(0)

			// Redelivery once parent is available: decrypted and emitted
			const second = await run(
				addOptionMsg(),
				async key =>
					key.id === PARENT_ID
						? {
								pollCreationMessageV6: { name: 'Lunch?', allowAddOption: true },
								messageContextInfo: { messageSecret: secret }
							}
						: undefined,
				undefined,
				cache
			)
			const [[update]] = second['messages.update'] as [[{ key: WAMessageKey; update: WAMessage }]]
			expect(update.update.pollAddOption?.addOption?.optionName).toBe('Tacos')
			expect(second['chats.update']).toBeUndefined()
			expect(map.size).toBe(1)
		})
	})
})

function range(start: number, length: number) {
	return Array.from({ length }, (_, i) => (start + i) & 0xff)
}
