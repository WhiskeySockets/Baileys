import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { proto } from '../index.js'

describe('WAProto field numbers', () => {
	it('encodes pollResultSnapshotMessageV3 as field 115, like WA Web', () => {
		const bytes = proto.Message.encode({
			pollResultSnapshotMessageV3: { name: 'poll', pollVotes: [{ optionName: 'a', optionVoteCount: 1 }] }
		}).finish()

		// tag = (115 << 3) | 2 (length-delimited) = 922, varint 0x9a 0x07
		assert.deepEqual(Array.from(bytes.subarray(0, 2)), [0x9a, 0x07])

		const decoded = proto.Message.decode(bytes)
		assert.equal(decoded.pollResultSnapshotMessageV3?.name, 'poll')
		assert.equal(decoded.pollResultSnapshotMessageV3?.pollVotes?.[0]?.optionName, 'a')
	})

	it('rejects encoding messages nested past the depth limit', () => {
		let message = { conversation: 'leaf' }
		for (let i = 0; i < 200; i++) {
			message = { extendedTextMessage: { text: 'q', contextInfo: { quotedMessage: message } } }
		}

		assert.throws(() => proto.Message.encode(message).finish(), /depth/)
	})
})
