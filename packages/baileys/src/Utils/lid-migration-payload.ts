import { Boom } from '@hapi/boom'
import { readFields } from './proto-wire'

export type LIDMigrationMapping = { pn: number; assignedLid: number; latestLid?: number }

export type LIDMigrationMappingSyncPayload = {
	pnToLidMappings: LIDMigrationMapping[]
	chatDbMigrationTimestamp?: number
}

const readUint64 = (value: number | Uint8Array, name: string) => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
		throw new Boom(`invalid ${name} in LID migration mapping payload`, { statusCode: 400 })
	}

	return value
}

/**
 * Decodes `ProtocolMessage.lidMigrationMappingSyncMessage.encodedMappingPayload`.
 * WhatsApp Web no longer has `LIDMigrationMappingSyncPayload` in its schema, so protococktail 3.x
 * dropped it, but phones still send it:
 * `{ repeated LIDMigrationMapping pnToLidMappings = 1; optional uint64 chatDbMigrationTimestamp = 2 }`,
 * `LIDMigrationMapping { uint64 pn = 1; uint64 assignedLid = 2; optional uint64 latestLid = 3 }`.
 */
export const decodeLIDMigrationMappingSyncPayload = (bytes: Uint8Array): LIDMigrationMappingSyncPayload => {
	const payload: LIDMigrationMappingSyncPayload = { pnToLidMappings: [] }
	for (const { field, value } of readFields(bytes)) {
		if (field === 1 && value instanceof Uint8Array) {
			const mapping: LIDMigrationMapping = { pn: 0, assignedLid: 0 }
			for (const inner of readFields(value)) {
				if (inner.field === 1) mapping.pn = readUint64(inner.value, 'pn')
				else if (inner.field === 2) mapping.assignedLid = readUint64(inner.value, 'assignedLid')
				else if (inner.field === 3) mapping.latestLid = readUint64(inner.value, 'latestLid')
			}

			payload.pnToLidMappings.push(mapping)
		} else if (field === 2) {
			payload.chatDbMigrationTimestamp = readUint64(value, 'chatDbMigrationTimestamp')
		}
	}

	return payload
}
