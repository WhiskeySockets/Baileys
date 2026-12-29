import { BinaryInfo, encodeWAM } from '../../WAM'
import { FLAG_BYTE, FLAG_EVENT, FLAG_EXTENDED, FLAG_FIELD, FLAG_GLOBAL } from '../../WAM/constants'

type DecodedRecord = {
	recordType: number
	isExtended: boolean
	key: number
	value: number | string | null
}

const decodeWamRecords = (buf: Buffer): DecodedRecord[] => {
	expect(buf.toString('utf8', 0, 3)).toBe('WAM')
	const records: DecodedRecord[] = []
	let offset = 8

	while (offset < buf.length) {
		const header = buf.readUInt8(offset++)
		const recordType = header & 0x03
		const isExtended = (header & FLAG_EXTENDED) !== 0
		const isWideKey = (header & FLAG_BYTE) !== 0
		const valueType = header >> 4

		const key = isWideKey ? buf.readUInt16LE(offset) : buf.readUInt8(offset)
		offset += isWideKey ? 2 : 1

		let value: number | string | null
		switch (valueType) {
			case 0:
				value = null
				break
			case 1:
				value = 0
				break
			case 2:
				value = 1
				break
			case 3:
				value = buf.readInt8(offset)
				offset += 1
				break
			case 4:
				value = buf.readInt16LE(offset)
				offset += 2
				break
			case 5:
				value = buf.readInt32LE(offset)
				offset += 4
				break
			case 7:
				value = buf.readDoubleLE(offset)
				offset += 8
				break
			case 8: {
				const len = buf.readUInt8(offset++)
				value = buf.toString('utf8', offset, offset + len)
				offset += len
				break
			}

			case 9: {
				const len = buf.readUInt16LE(offset)
				offset += 2
				value = buf.toString('utf8', offset, offset + len)
				offset += len
				break
			}

			case 10: {
				const len = buf.readUInt32LE(offset)
				offset += 4
				value = buf.toString('utf8', offset, offset + len)
				offset += len
				break
			}

			default:
				throw new Error(`Unexpected WAM value type: ${valueType}`)
		}

		records.push({ recordType, isExtended, key, value })
	}

	return records
}

describe('encodeWAM', () => {
	it('encodes all event properties with FLAG_FIELD and marks only the last field with FLAG_EXTENDED', () => {
		const info = new BinaryInfo({
			sequence: 1,
			events: [
				{
					WamDroppedEvent: {
						props: {
							droppedEventCode: 42,
							droppedEventCount: 5,
							isFromWamsys: 1
						},
						globals: {}
					}
				}
			]
		})

		const records = decodeWamRecords(encodeWAM(info))
		expect(records).toEqual([
			{ recordType: FLAG_EVENT, isExtended: false, key: 4358, value: -1 },
			{ recordType: FLAG_FIELD, isExtended: false, key: 1, value: 42 },
			{ recordType: FLAG_FIELD, isExtended: false, key: 2, value: 5 },
			{ recordType: FLAG_FIELD, isExtended: true, key: 3, value: 1 }
		])
	})

	it('omits null event properties and marks the last non-null property as extended', () => {
		const info = new BinaryInfo({
			events: [
				{
					WamDroppedEvent: {
						props: {
							droppedEventCode: 42,
							droppedEventCount: null,
							isFromWamsys: null
						},
						globals: {}
					}
				}
			]
		})

		const records = decodeWamRecords(encodeWAM(info))
		expect(records).toEqual([
			{ recordType: FLAG_EVENT, isExtended: false, key: 4358, value: -1 },
			{ recordType: FLAG_FIELD, isExtended: true, key: 1, value: 42 }
		])
	})

	it('marks the event header as extended and emits no field records when all properties are null', () => {
		const info = new BinaryInfo({
			events: [
				{
					WamDroppedEvent: {
						props: {
							droppedEventCode: null,
							droppedEventCount: null
						},
						globals: {}
					}
				}
			]
		})

		const records = decodeWamRecords(encodeWAM(info))
		expect(records).toEqual([{ recordType: FLAG_EVENT, isExtended: true, key: 4358, value: -1 }])
	})

	it('marks the event header as extended when props is empty', () => {
		const info = new BinaryInfo({
			events: [
				{
					WamDroppedEvent: {
						props: {},
						globals: {}
					}
				}
			]
		})

		const records = decodeWamRecords(encodeWAM(info))
		expect(records).toEqual([{ recordType: FLAG_EVENT, isExtended: true, key: 4358, value: -1 }])
	})

	it('still encodes null global attributes as FLAG_GLOBAL clear records', () => {
		const info = new BinaryInfo({
			events: [
				{
					WamDroppedEvent: {
						props: { droppedEventCode: 7 },
						globals: { sequenceNumber: null }
					}
				}
			]
		})

		const records = decodeWamRecords(encodeWAM(info))
		expect(records).toEqual([
			{ recordType: FLAG_GLOBAL, isExtended: false, key: 3433, value: null },
			{ recordType: FLAG_EVENT, isExtended: false, key: 4358, value: -1 },
			{ recordType: FLAG_FIELD, isExtended: true, key: 1, value: 7 }
		])
	})
})
