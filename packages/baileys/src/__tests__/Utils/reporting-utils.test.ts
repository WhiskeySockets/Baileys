import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import type { WAMessageKey } from '../../Types'
import {
	getMessageReportingToken,
	getReportingTokenContent,
	shouldIncludeReportingToken
} from '../../Utils/reporting-utils'
import type { BinaryNode } from '../../WABinary'

describe('Reporting Utils', () => {
	describe('shouldIncludeReportingToken', () => {
		const includedMessages: [string, proto.IMessage][] = [
			['conversation', { conversation: 'Hello' }],
			['extendedTextMessage', { extendedTextMessage: { text: 'Link' } }],
			['imageMessage', { imageMessage: { url: 'url', mimetype: 'image/jpeg' } }],
			['videoMessage', { videoMessage: { url: 'url', mimetype: 'video/mp4' } }],
			['documentMessage', { documentMessage: { url: 'url', mimetype: 'application/pdf' } }],
			['audioMessage', { audioMessage: { url: 'url', mimetype: 'audio/ogg' } }],
			['stickerMessage', { stickerMessage: { url: 'url', mimetype: 'image/webp' } }],
			['edit', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, key: { id: 'id' } } }]
		]

		const excludedMessages: [string, proto.IMessage][] = [
			['reactionMessage', { reactionMessage: { key: { id: 'id' }, text: '👍' } }],
			[
				'encReactionMessage',
				{
					encReactionMessage: { targetMessageKey: { id: 'id' }, encPayload: Buffer.from('x'), encIv: Buffer.from('x') }
				}
			],
			[
				'pollUpdateMessage',
				{
					pollUpdateMessage: {
						pollCreationMessageKey: { id: 'id' },
						vote: { encPayload: Buffer.from('x'), encIv: Buffer.from('x') }
					}
				}
			],
			[
				'encEventResponseMessage',
				{
					encEventResponseMessage: {
						eventCreationMessageKey: { id: 'id' },
						encPayload: Buffer.from('x'),
						encIv: Buffer.from('x')
					}
				}
			],
			['revoke', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: 'id' } } }],
			['decoded revoke, whose type is the default', { protocolMessage: { key: { id: 'id' } } }],
			[
				'member label change',
				{ protocolMessage: { type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE } }
			],
			['unschedule', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE } }]
		]

		it.each(includedMessages)('should return true for %s', (_, message) => {
			expect(shouldIncludeReportingToken(message)).toBe(true)
		})

		it.each(excludedMessages)('should return false for %s', (_, message) => {
			expect(shouldIncludeReportingToken(message)).toBe(false)
		})
	})

	describe('getMessageReportingToken', () => {
		const createKey = (overrides?: Partial<WAMessageKey>): WAMessageKey => ({
			id: 'test-id',
			fromMe: true,
			remoteJid: '123@s.whatsapp.net',
			...overrides
		})

		const withSecret = (content: proto.IMessage, secret = randomBytes(32)): proto.IMessage => ({
			...content,
			messageContextInfo: { messageSecret: secret }
		})

		const encode = (msg: proto.IMessage) => Buffer.from(proto.Message.encode(msg).finish())
		const getToken = (result: BinaryNode | null): Buffer | undefined => {
			const content = result?.content
			if (Array.isArray(content) && content[0]) {
				return content[0].content as Buffer | undefined
			}

			return undefined
		}

		it('computes the token from the encoded message without its padding', async () => {
			const msg = withSecret({ conversation: 'Sync check' })
			const bytes = proto.Message.encode(msg).finish()
			const result = await getMessageReportingToken(bytes, msg, createKey())
			expect(result?.tag).toBe('reporting')
			expect(getToken(result)).toHaveLength(16)
		})

		it('should return null when message secret is missing', async () => {
			const msg: proto.IMessage = { conversation: 'Hello' }
			expect(await getMessageReportingToken(encode(msg), msg, createKey())).toBeNull()
		})

		it('should return null when message key id is missing', async () => {
			const msg = withSecret({ conversation: 'Hello' })
			expect(await getMessageReportingToken(encode(msg), msg, createKey({ id: '' }))).toBeNull()
		})

		it('should return valid reporting node structure', async () => {
			const msg = withSecret({ conversation: 'Hello' })
			const result = await getMessageReportingToken(encode(msg), msg, createKey())

			expect(result).toMatchObject({ tag: 'reporting', attrs: {} })
			const content = result?.content as any[]
			expect(content).toHaveLength(1)
			expect(content[0]).toMatchObject({ tag: 'reporting_token', attrs: { v: '2' } })
			expect(content[0].content).toHaveLength(16)
		})

		it('should produce consistent tokens for the same input', async () => {
			const secret = randomBytes(32)
			const msg = withSecret({ conversation: 'Test' }, secret)
			const encoded = encode(msg)
			const key = createKey()

			const token1 = getToken(await getMessageReportingToken(encoded, msg, key))
			const token2 = getToken(await getMessageReportingToken(encoded, msg, key))
			expect(token1).toEqual(token2)
		})

		const uniquenessTests: [string, () => [proto.IMessage, WAMessageKey, proto.IMessage, WAMessageKey]][] = [
			[
				'different secrets',
				() => {
					const msg1 = withSecret({ conversation: 'Same' }, randomBytes(32))
					const msg2 = withSecret({ conversation: 'Same' }, randomBytes(32))
					return [msg1, createKey(), msg2, createKey()]
				}
			],
			[
				'different message IDs',
				() => {
					const secret = randomBytes(32)
					const msg = withSecret({ conversation: 'Same' }, secret)
					return [msg, createKey({ id: 'id-1' }), msg, createKey({ id: 'id-2' })]
				}
			],
			[
				'different remoteJids',
				() => {
					const secret = randomBytes(32)
					const msg = withSecret({ conversation: 'Same' }, secret)
					return [
						msg,
						createKey({ remoteJid: '111@s.whatsapp.net' }),
						msg,
						createKey({ remoteJid: '222@s.whatsapp.net' })
					]
				}
			]
		]

		it.each(uniquenessTests)('should produce different tokens for %s', async (_, setup) => {
			const [msg1, key1, msg2, key2] = setup()
			const token1 = getToken(await getMessageReportingToken(encode(msg1), msg1, key1))
			const token2 = getToken(await getMessageReportingToken(encode(msg2), msg2, key2))
			expect(token1).not.toEqual(token2)
		})

		it.each([
			['group messages', { remoteJid: '123@g.us', participant: '456@s.whatsapp.net' }],
			['incoming messages', { fromMe: false }]
		])('should handle %s', async (_, keyOverrides) => {
			const msg = withSecret({ conversation: 'Test' })
			const result = await getMessageReportingToken(encode(msg), msg, createKey(keyOverrides))
			expect(result?.tag).toBe('reporting')
		})
	})

	describe('getReportingTokenContent', () => {
		const varint = (value: bigint | number): Buffer => {
			let v = BigInt(value)
			const parts: number[] = []
			while (v > 0x7fn) {
				parts.push(Number(v & 0x7fn) | 0x80)
				v >>= 7n
			}

			parts.push(Number(v))
			return Buffer.from(parts)
		}

		const tagOf = (field: number, wire: number) => varint((BigInt(field) << 3n) | BigInt(wire))
		const lenField = (field: number, payload: Buffer) =>
			Buffer.concat([tagOf(field, 2), varint(payload.length), payload])
		const varintField = (field: number, value: bigint | number) => Buffer.concat([tagOf(field, 0), varint(value)])
		const conversation = (text: string) => lenField(1, Buffer.from(text))

		describe('wrapped messages (m: true)', () => {
			const wrappers: [string, (inner: Buffer) => Buffer][] = [
				['viewOnceMessage', inner => lenField(37, lenField(1, inner))],
				['documentWithCaptionMessage', inner => lenField(53, lenField(1, inner))],
				['viewOnceMessageV2', inner => lenField(55, lenField(1, inner))],
				['editedMessage', inner => lenField(58, lenField(1, inner))],
				['protocolMessage.editedMessage', inner => lenField(12, lenField(14, inner))]
			]

			it.each(wrappers)('%s keeps inner message content', (_, wrap) => {
				const a = getReportingTokenContent(wrap(conversation('one')))
				const b = getReportingTokenContent(wrap(conversation('two')))
				expect(a).not.toBeNull()
				expect(b).not.toBeNull()
				expect(a).not.toEqual(b)
				expect(a!.includes(Buffer.from('one'))).toBe(true)
			})

			it('keeps nested imageMessage fields', () => {
				const image = (caption: string) => lenField(3, lenField(3, Buffer.from(caption)))
				const a = getReportingTokenContent(lenField(37, lenField(1, image('a'))))
				const b = getReportingTokenContent(lenField(37, lenField(1, image('b'))))
				expect(a).not.toBeNull()
				expect(a).not.toEqual(b)
			})

			it('returns null for wrappers nested beyond the recursion limit without throwing', () => {
				let msg = conversation('deep')
				for (let i = 0; i < 150; i++) {
					msg = lenField(37, lenField(1, msg))
				}

				expect(() => getReportingTokenContent(msg)).not.toThrow()
				expect(getReportingTokenContent(msg)).toBeNull()
			})

			it.each([
				[50, false],
				[51, true]
			])('recursion limit boundary with %d wrappers returns null: %s', (count, expectNull) => {
				// each wrapper adds two levels of recursion: 50 -> depth 100 (allowed), 51 -> depth 102 (rejected)
				let msg = conversation('deep')
				for (let i = 0; i < count; i++) {
					msg = lenField(37, lenField(1, msg))
				}

				const result = getReportingTokenContent(msg)
				if (expectNull) {
					expect(result).toBeNull()
				} else {
					expect(result).not.toBeNull()
				}
			})

			it('accepts moderately nested wrappers', () => {
				let msg = conversation('deep')
				for (let i = 0; i < 10; i++) {
					msg = lenField(37, lenField(1, msg))
				}

				expect(getReportingTokenContent(msg)).not.toBeNull()
			})
		})

		describe('64-bit varints', () => {
			it('preserves 6-byte timestamps (protocolMessage.timestampMs)', () => {
				const ts = varintField(15, 1_700_000_000_000)
				expect(varint(1_700_000_000_000).length).toBe(6)
				expect(getReportingTokenContent(lenField(12, ts))).toEqual(lenField(12, ts))
			})

			it('preserves 10-byte negative int32/int64 varints', () => {
				const negative = varintField(1, 0xffffffffffffffffn)
				expect(negative.length).toBe(11)
				expect(getReportingTokenContent(lenField(12, negative))).toEqual(lenField(12, negative))
			})

			it('skips 10-byte varints in unknown fields', () => {
				const unknown = varintField(999, 0xffffffffffffffffn)
				expect(getReportingTokenContent(Buffer.concat([unknown, conversation('x')]))).toEqual(conversation('x'))
			})

			it('accepts 5-byte padded length varints with bit 31 clear', () => {
				const padded = Buffer.concat([tagOf(1, 2), Buffer.from([0x82, 0x80, 0x80, 0x80, 0x00]), Buffer.from('ok')])
				expect(getReportingTokenContent(padded)).toEqual(padded)
			})

			it('accepts the maximum 10-byte uint64 varint (10th byte 0x01)', () => {
				const maxVarint = Buffer.concat([Buffer.alloc(9, 0xff), Buffer.from([0x01])])
				const unknown = Buffer.concat([tagOf(999, 0), maxVarint])
				expect(getReportingTokenContent(Buffer.concat([unknown, conversation('x')]))).toEqual(conversation('x'))

				const known = Buffer.concat([tagOf(1, 0), maxVarint])
				expect(getReportingTokenContent(known)).toEqual(known)
			})

			it('accepts the maximum uint32 tag and skips the unknown field', () => {
				const maxTag = varint(0xfffffff8n)
				expect(maxTag.length).toBe(5)
				const unknown = Buffer.concat([maxTag, varint(5)])
				expect(getReportingTokenContent(Buffer.concat([unknown, conversation('x')]))).toEqual(conversation('x'))
			})
		})

		describe('malformed input', () => {
			const tenFF = Buffer.alloc(10, 0xff)

			it('rejects 5-byte length with bit 31 set', () => {
				// 0x80000000 decoded with signed 32-bit shifts was -2147483648, so valEnd < 0 <= data.length
				// bypassed the bounds check
				const bad = Buffer.concat([tagOf(1, 2), Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08]), Buffer.from('abc')])
				expect(getReportingTokenContent(bad)).toBeNull()
			})

			it('rejects length larger than remaining data', () => {
				expect(getReportingTokenContent(Buffer.concat([tagOf(1, 2), varint(10), Buffer.from('abc')]))).toBeNull()
			})

			it('rejects varints with more than 10 bytes', () => {
				const bad = Buffer.concat([tagOf(999, 0), Buffer.alloc(10, 0x80), Buffer.from([0x00])])
				expect(getReportingTokenContent(bad)).toBeNull()
			})

			it('rejects a 10th byte greater than 0x01', () => {
				const bad = Buffer.concat([tagOf(999, 0), tenFF.subarray(0, 9), Buffer.from([0x02])])
				expect(getReportingTokenContent(bad)).toBeNull()
			})

			it('rejects truncated varints', () => {
				expect(getReportingTokenContent(Buffer.from([0x08, 0x80]))).toBeNull()
			})

			it('rejects field number 0', () => {
				expect(getReportingTokenContent(Buffer.concat([tagOf(0, 0), Buffer.from([0x01])]))).toBeNull()
			})

			it('rejects tags above uint32', () => {
				const bad = Buffer.concat([varint(0x100000000n), Buffer.from([0x01])])
				expect(getReportingTokenContent(bad)).toBeNull()
			})
		})
	})
})
