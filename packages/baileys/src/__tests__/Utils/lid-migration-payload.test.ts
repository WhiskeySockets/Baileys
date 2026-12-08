import { decodeLIDMigrationMappingSyncPayload } from '../../Utils/lid-migration-payload'
import { bytesField, varintField } from '../../Utils/proto-wire'

describe('decodeLIDMigrationMappingSyncPayload', () => {
	it('reads the mappings and the migration timestamp', () => {
		const bytes = Buffer.concat([
			bytesField(1, Buffer.concat([varintField(1, 15551234567), varintField(2, 123456789012345)])),
			bytesField(
				1,
				Buffer.concat([varintField(1, 447700900123), varintField(2, 111111111111111), varintField(3, 222222222222222)])
			),
			varintField(2, 1765000000)
		])
		expect(decodeLIDMigrationMappingSyncPayload(bytes)).toEqual({
			pnToLidMappings: [
				{ pn: 15551234567, assignedLid: 123456789012345 },
				{ pn: 447700900123, assignedLid: 111111111111111, latestLid: 222222222222222 }
			],
			chatDbMigrationTimestamp: 1765000000
		})
	})

	it('returns no mappings for an empty payload', () => {
		expect(decodeLIDMigrationMappingSyncPayload(new Uint8Array(0))).toEqual({ pnToLidMappings: [] })
	})

	it('rejects a mapping field with the wrong wire type', () => {
		expect(() => decodeLIDMigrationMappingSyncPayload(bytesField(1, bytesField(1, Buffer.from('x'))))).toThrow(
			'invalid pn'
		)
	})
})
