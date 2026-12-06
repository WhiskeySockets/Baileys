import { proto } from '../../../WAProto/index.js'

describe('WAProto field numbers', () => {
	it('encodes pollResultSnapshotMessageV3 as field 115, like WA Web', () => {
		const bytes = proto.Message.encode({
			pollResultSnapshotMessageV3: { name: 'poll', pollVotes: [{ optionName: 'a', optionVoteCount: 1 }] }
		}).finish()

		// tag = (115 << 3) | 2 (length-delimited) = 922, varint 0x9a 0x07
		expect(Array.from(bytes.subarray(0, 2))).toEqual([0x9a, 0x07])

		const decoded = proto.Message.decode(bytes)
		expect(decoded.pollResultSnapshotMessageV3?.name).toBe('poll')
		expect(decoded.pollResultSnapshotMessageV3?.pollVotes?.[0]?.optionName).toBe('a')
	})

	it('rejects messages nested past the decoder depth limit instead of overflowing the stack', () => {
		let message: proto.IMessage = { conversation: 'leaf' }
		for (let i = 0; i < 200; i++) {
			message = { extendedTextMessage: { text: 'q', contextInfo: { quotedMessage: message } } }
		}

		expect(() => proto.Message.encode(message).finish()).toThrow(/depth/)
	})
})
