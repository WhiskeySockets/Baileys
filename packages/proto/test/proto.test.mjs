import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import protobuf from 'protobufjs/minimal.js'
import { proto } from '../index.js'

const { Writer } = protobuf

describe('repeated numbers', () => {
	// WA Web throws on the whole message when one of these arrives packed (WAProtoUtils.typeToEncType)
	it('writes ImageMessage.scanLengths unpacked, like WA Web', () => {
		const bytes = proto.Message.ImageMessage.encode({ scanLengths: [1, 300] }).finish()
		assert.equal(Buffer.from(bytes).toString('hex'), 'b00101b001ac02')
		assert.deepEqual(proto.Message.ImageMessage.decode(bytes).scanLengths, [1, 300])
	})

	it('still reads a packed scanLengths', () => {
		const packed = Buffer.from('b2010301ac02', 'hex')
		assert.deepEqual(proto.Message.ImageMessage.decode(packed).scanLengths, [1, 300])
	})

	it('keeps DeviceListMetadata.senderKeyIndexes packed', () => {
		const bytes = proto.DeviceListMetadata.encode({ senderKeyIndexes: [1, 2] }).finish()
		assert.equal(Buffer.from(bytes).toString('hex'), '1a020102')
	})
})

describe('field numbers', () => {
	it('encodes pollResultSnapshotMessageV3 as field 115, like WA Web', () => {
		const bytes = proto.Message.encode({
			pollResultSnapshotMessageV3: { name: 'poll', pollVotes: [{ optionName: 'a', optionVoteCount: 1 }] }
		}).finish()

		// tag = (115 << 3) | 2 (length-delimited) = 922, varint 0x9a 0x07
		assert.deepEqual(Array.from(bytes.subarray(0, 2)), [0x9a, 0x07])

		const decoded = proto.Message.decode(bytes)
		assert.equal(decoded.pollResultSnapshotMessageV3?.name, 'poll')
		assert.equal(decoded.pollResultSnapshotMessageV3?.pollVotes?.[0]?.optionName, 'a')
		assert.equal(decoded.pollResultSnapshotMessage, null)
	})
})

describe('nesting depth limit', () => {
	const depth = 200

	it('refuses to encode messages nested past the limit', () => {
		let message = { conversation: 'leaf' }
		for (let i = 0; i < depth; i++) {
			message = { extendedTextMessage: { text: 'q', contextInfo: { quotedMessage: message } } }
		}

		assert.throws(() => proto.Message.encode(message).finish(), /depth/)
	})

	it('refuses to decode messages nested past the limit instead of overflowing the stack', () => {
		// Message.extendedTextMessage = 6, ExtendedTextMessage.contextInfo = 17,
		// ContextInfo.quotedMessage = 3, written by hand so the encoder's own limit is not involved.
		const field = (number, bytes) => new Writer().uint32((number << 3) | 2).bytes(bytes).finish()
		let bytes = proto.Message.encode({ conversation: 'leaf' }).finish()
		for (let i = 0; i < depth; i++) {
			bytes = field(6, field(17, field(3, bytes)))
		}

		assert.throws(() => proto.Message.decode(bytes), /depth/)
	})

	it('still decodes ordinary quote chains', () => {
		let message = { conversation: 'leaf' }
		for (let i = 0; i < 10; i++) {
			message = { extendedTextMessage: { text: `q${i}`, contextInfo: { quotedMessage: message } } }
		}

		const decoded = proto.Message.decode(proto.Message.encode(message).finish())
		assert.equal(decoded.extendedTextMessage?.text, 'q9')
	})
})

describe('round trips', () => {
	const roundTrip = (type, value) => type.toObject(type.decode(type.encode(value).finish()), { longs: String })

	it('WebMessageInfo with key, timestamp and nested message', () => {
		const out = roundTrip(proto.WebMessageInfo, {
			key: { remoteJid: '123@s.whatsapp.net', fromMe: true, id: 'ABCDEF' },
			messageTimestamp: 1733350000,
			message: { extendedTextMessage: { text: 'hello', contextInfo: { stanzaId: 'X', participant: 'p' } } },
			status: proto.WebMessageInfo.Status.READ
		})

		assert.deepEqual(out.key, { remoteJid: '123@s.whatsapp.net', fromMe: true, id: 'ABCDEF' })
		assert.equal(out.messageTimestamp, '1733350000')
		assert.equal(out.message.extendedTextMessage.text, 'hello')
		assert.equal(out.message.extendedTextMessage.contextInfo.stanzaId, 'X')
		assert.equal(out.status, proto.WebMessageInfo.Status.READ)
	})

	it('uint64 values past 2^53 survive as strings', () => {
		const out = roundTrip(proto.Message.ImageMessage, { fileLength: '18446744073709551615', mimetype: 'image/jpeg' })
		assert.equal(out.fileLength, '18446744073709551615')
		assert.equal(out.mimetype, 'image/jpeg')
	})

	it('SyncActionValue with an enum and a repeated field', () => {
		const out = roundTrip(proto.SyncActionValue, {
			timestamp: 1,
			muteAction: { muted: true, muteEndTimestamp: 2 },
			labelEditAction: { name: 'work', color: 3 }
		})

		assert.equal(out.muteAction.muted, true)
		assert.equal(out.muteAction.muteEndTimestamp, '2')
		assert.equal(out.labelEditAction.name, 'work')
	})

	it('ADVSignedDeviceIdentity bytes', () => {
		const details = Uint8Array.from([1, 2, 3, 250])
		const decoded = proto.ADVSignedDeviceIdentity.decode(
			proto.ADVSignedDeviceIdentity.encode({ details, accountSignature: new Uint8Array(64) }).finish()
		)
		assert.deepEqual(Array.from(decoded.details), [1, 2, 3, 250])
		assert.equal(decoded.accountSignature.length, 64)
	})

	it('fromObject skips __proto__ keys', () => {
		const message = proto.Message.fromObject(JSON.parse('{"conversation":"x","__proto__":{"polluted":true}}'))
		assert.equal(message.conversation, 'x')
		assert.equal({}.polluted, undefined)
		assert.equal(message.polluted, undefined)
	})
})
