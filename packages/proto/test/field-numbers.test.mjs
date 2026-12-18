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

	it('round-trips the group history bundle types', () => {
		const bytes = proto.GroupHistory.encode({
			messages: [{ key: { id: 'A' } }],
			uncountedAssociatedMessageLists: [{ parentMessage: { id: 'B' }, associationType: 1 }],
			themeMessage: { key: { id: 'C' } }
		}).finish()
		// messages is field 1, length-delimited: tag 0x0a
		assert.equal(bytes[0], 0x0a)
		const decoded = proto.GroupHistory.decode(bytes)
		assert.equal(decoded.messages?.[0]?.key?.id, 'A')
		assert.equal(decoded.uncountedAssociatedMessageLists?.[0]?.parentMessage?.id, 'B')
		assert.equal(decoded.themeMessage?.key?.id, 'C')

		const withBytes = proto.GroupHistoryWithMessageBytes.decode(
			proto.GroupHistoryWithMessageBytes.encode({
				messages: [{ key: { id: 'D' }, messageBytes: new Uint8Array([1, 2]) }]
			}).finish()
		)
		assert.equal(withBytes.messages?.[0]?.key?.id, 'D')
		assert.deepEqual(Array.from(withBytes.messages?.[0]?.messageBytes ?? []), [1, 2])
	})

	it('round-trips membership form, media entry, routing and sync recovery types', () => {
		const form = proto.GroupMembershipFormSubmission.decode(
			proto.GroupMembershipFormSubmission.encode({
				questionAnswers: [{ question: { text: 'why?' }, answer: 'because' }],
				memberTagAnswer: { prompt: 'tag', memberTag: 'new' },
				schemaVersion: 2
			}).finish()
		)
		assert.equal(form.questionAnswers?.[0]?.answer, 'because')
		assert.equal(form.memberTagAnswer?.memberTag, 'new')

		const media = proto.MediaEntry.decode(
			proto.MediaEntry.encode({
				directPath: '/v/t62',
				downloadableThumbnail: { directPath: '/v/thumb', mediaKeyTimestamp: 7 },
				progressiveJpegDetails: { scanLengths: [10, 20] }
			}).finish()
		)
		assert.equal(media.downloadableThumbnail?.directPath, '/v/thumb')
		assert.deepEqual(media.progressiveJpegDetails?.scanLengths, [10, 20])

		const routing = proto.RoutingInfo.decode(
			proto.RoutingInfo.encode({ regionId: [1, 2], clusterId: [3], tcpKeepalive: true }).finish()
		)
		assert.deepEqual(routing.regionId, [1, 2])
		assert.equal(routing.tcpKeepalive, true)

		const recovery = proto.SyncdSnapshotRecovery.decode(
			proto.SyncdSnapshotRecovery.encode({
				collectionName: 'regular',
				mutationRecords: [{ keyId: new Uint8Array([9]) }]
			}).finish()
		)
		assert.equal(recovery.collectionName, 'regular')
		assert.deepEqual(Array.from(recovery.mutationRecords?.[0]?.keyId ?? []), [9])
	})

	it('round-trips QP filters and fingerprint types', () => {
		const clause = proto.QP.FilterClause.decode(
			proto.QP.FilterClause.encode({
				clauseType: proto.QP.ClauseType.AND,
				filters: [{ filterName: 'x', parameters: [{ key: 'k', value: 'v' }] }]
			}).finish()
		)
		assert.equal(clause.clauseType, 1)
		assert.equal(clause.filters?.[0]?.parameters?.[0]?.value, 'v')

		const fingerprint = proto.CombinedFingerprint.decode(
			proto.CombinedFingerprint.encode({
				version: 1,
				localFingerprint: { hostedState: proto.HostedState.HOSTED }
			}).finish()
		)
		assert.equal(fingerprint.localFingerprint?.hostedState, 1)
	})

	it('encodes the restored fields at their original numbers', () => {
		// lightE2Ee is MessageContextInfo field 22, varint: tag (22 << 3) = 176, varint 0xb0 0x01
		const context = proto.MessageContextInfo.encode({ lightE2Ee: true }).finish()
		assert.deepEqual(Array.from(context), [0xb0, 0x01, 0x01])
		// expiryTimestampMs is GroupRootKeyShareEntry field 3, varint: tag 0x18
		const entry = proto.GroupRootKeyShareEntry.encode({ expiryTimestampMs: 5 }).finish()
		assert.deepEqual(Array.from(entry), [0x18, 0x05])
		// requestId is VpcRequestMessage field 2, length-delimited: tag 0x12
		const vpc = proto.Message.VpcRequestMessage.encode({ requestId: 'r' }).finish()
		assert.deepEqual(Array.from(vpc), [0x12, 0x01, 0x72])
	})

	it('rejects encoding messages nested past the depth limit', () => {
		let message = { conversation: 'leaf' }
		for (let i = 0; i < 200; i++) {
			message = { extendedTextMessage: { text: 'q', contextInfo: { quotedMessage: message } } }
		}

		assert.throws(() => proto.Message.encode(message).finish(), /depth/)
	})
})
