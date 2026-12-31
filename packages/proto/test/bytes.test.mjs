import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import protobuf from 'protobufjs/minimal.js'
import { proto } from '../index.js'

const { Message } = proto
const { ImageMessage } = Message
const read = text => ImageMessage.fromObject({ mediaKey: text }).mediaKey
const hex = bytes => Buffer.from(bytes).toString('hex')

class CustomWriter extends protobuf.Writer {}
class CustomBufferWriter extends protobuf.BufferWriter {}
const writers = [() => undefined, () => protobuf.Writer.create(), () => new CustomWriter(), () => new CustomBufferWriter()]

describe('bytes fields', () => {
	it('reads base64 up to the first padding', () => {
		const cases = [
			['AAE=AAEC', [0, 1]],
			['AQ==AQID', [1]],
			['AA=A', [0]],
			['AQI==', [1, 2]],
			['AQ=====', [1]],
			['AQI=\n', [1, 2]],
			[`AQ=${'A'.repeat(400)}`, [1]]
		]
		for (const [text, bytes] of cases) {
			const result = read(text)
			assert.deepEqual([...result], bytes, text)
			assert.ok(Buffer.isBuffer(result))
			const { mediaKey } = ImageMessage.decode(
				ImageMessage.encode({ mediaKey: result }).finish()
			)
			assert.deepEqual([...mediaKey], bytes, text)
		}

		// In a list and inside another message too.
		const { fastRatchetKeySenderKeyDistributionMessage: nested } = Message.fromObject({
			fastRatchetKeySenderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: 'AAE=AAEC' }
		})
		assert.deepEqual([...nested.axolotlSenderKeyDistributionMessage], [0, 1])
		assert.deepEqual(proto.SyncdSnapshot.fromObject({ mac: 'AQI==' }).mac, Buffer.from([1, 2]))
	})

	it('reads valid base64 of every length, with and without padding', () => {
		for (let length = 0; length < 100; length++) {
			const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + length) & 255))
			const text = bytes.toString('base64')
			assert.deepEqual(read(text), bytes)
			assert.deepEqual(read(text.replace(/=+$/, '')), bytes)
		}
	})

	it('still rejects other letters and a single letter at the end', () => {
		for (const text of ['A', 'AAECA', 'AA-_', 'AA EC', 'A===', '=', 'AAEC=']) {
			assert.throws(() => read(text), { message: 'invalid encoding' }, text)
		}
	})

	it('reads base64 without padding in a list', () => {
		const { PollVoteMessage } = Message
		for (const writer of writers) {
			const bytes = PollVoteMessage.encode({ selectedOptions: ['AQI', Buffer.from([3, 4]), 'BQ', 'BgcI'] }, writer()).finish()
			assert.deepEqual(PollVoteMessage.decode(bytes).selectedOptions.map(hex), ['0102', '0304', '05', '060708'])
		}
	})

	it('reads a String object like a string', () => {
		for (const writer of writers) {
			assert.equal(hex(ImageMessage.encode({ mediaKey: new String('AQID') }, writer()).finish()), '4203010203')
		}
	})

	it('treats negative lengths as empty', () => {
		for (const mediaKey of [{ length: -1 }, { length: 6 - 2 ** 32 }]) {
			assert.equal(hex(ImageMessage.encode({ mediaKey }).finish()), '4200')
			assert.equal(ImageMessage.toObject({ mediaKey }, { bytes: String }).mediaKey, '')
		}
		assert.equal(hex(ImageMessage.encode({ mediaKey: { length: 2, 0: 7, 1: 8 } }).finish()), '42020708')
	})
})

describe('text fields', () => {
	it('writes empty bytes as empty text and rejects others', () => {
		for (const writer of writers) {
			for (const conversation of [Buffer.alloc(0), new Uint8Array(0)]) {
				assert.equal(hex(Message.encode({ conversation }, writer()).finish()), '0a00')
			}
			assert.throws(() => Message.encode({ conversation: Buffer.from('ab') }, writer()).finish(), TypeError)
		}
	})
})

describe('64-bit fields', () => {
	it('reads both halves of an object with getters', () => {
		const timestamp = {
			low: 7,
			get high() {
				proto.ADVDeviceIdentity.encode({ timestamp: { low: 5, high: 6 } }).finish()
				return 1
			}
		}
		assert.equal(hex(proto.ADVDeviceIdentity.encode({ timestamp }).finish()), '108780808010')
	})
})
