import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Long from 'long'
import { proto } from '../index.js'

function convertLong(value, unsigned, longs) {
	const field = unsigned ? 'fileLength' : 'mediaKeyTimestamp'
	return proto.Message.ImageMessage.toObject({ [field]: value }, { longs })[field]
}

describe('BigInt vs Long equivalence validation', () => {
	// Test cases: [description, Long value, unsigned flag]
	const testCases = [
		// Basic values
		['zero unsigned', Long.fromNumber(0, true), true],
		['zero signed', Long.fromNumber(0, false), false],
		['one unsigned', Long.fromNumber(1, true), true],
		['one signed', Long.fromNumber(1, false), false],

		// Typical WhatsApp timestamps (seconds since epoch)
		['timestamp 2023', Long.fromNumber(1700000000, true), true],
		['timestamp 2025', Long.fromNumber(1750000000, true), true],
		['timestamp as signed', Long.fromNumber(1700000000, false), false],

		// File sizes
		['small file', Long.fromNumber(1024, true), true],
		['medium file 10MB', Long.fromNumber(10485760, true), true],
		['large file 2GB', Long.fromNumber(2147483648, true), true],

		// Boundary values - 32-bit
		['max int32', Long.fromNumber(2147483647, false), false],
		['min int32', Long.fromNumber(-2147483648, false), false],
		['max uint32', Long.fromNumber(4294967295, true), true],

		// Around MAX_SAFE_INTEGER
		['MAX_SAFE_INTEGER', Long.fromString('9007199254740991', false), false],
		['MAX_SAFE_INTEGER + 1', Long.fromString('9007199254740992', false), false],
		['MAX_SAFE_INTEGER unsigned', Long.fromString('9007199254740991', true), true],

		// Large unsigned values
		['large unsigned', Long.fromString('9999999999999999999', true), true],
		['max uint64', Long.fromString('18446744073709551615', true), true],
		['max uint64 - 1', Long.fromString('18446744073709551614', true), true],

		// Signed negative values
		['negative one', Long.fromNumber(-1, false), false],
		['negative small', Long.fromNumber(-100, false), false],
		['negative large', Long.fromNumber(-2147483648, false), false],
		['min int64', Long.fromString('-9223372036854775808', false), false],
		['max int64', Long.fromString('9223372036854775807', false), false],
		['-1 as signed Long', Long.fromBits(-1, -1, false), false],

		// Tricky bit patterns
		['high=1, low=0', Long.fromBits(0, 1, true), true],
		['high=0, low=-1 (0xFFFFFFFF)', Long.fromBits(-1, 0, true), true],
		['high=-1, low=-1 unsigned (max uint64)', Long.fromBits(-1, -1, true), true],
		['high=0x7FFFFFFF, low=0xFFFFFFFF (max int64)', Long.fromBits(-1, 0x7fffffff, false), false],
		['high=0x80000000, low=0 (min int64)', Long.fromBits(0, -2147483648, false), false],

		// Powers of 2
		['2^32', Long.fromString('4294967296', true), true],
		['2^32 signed', Long.fromString('4294967296', false), false],
		['2^48', Long.fromString('281474976710656', true), true],
		['2^63', Long.fromString('9223372036854775808', true), true]
	]

	describe('longToString equivalence', () => {
		for (const [desc, longVal, unsigned] of testCases) {
			it(`${desc}: Long(${longVal.low}, ${longVal.high}, ${unsigned})`, () => {
				assert.equal(convertLong(longVal, unsigned, String), longVal.toString())
			})
		}
	})

	describe('longToNumber equivalence', () => {
		for (const [desc, longVal, unsigned] of testCases) {
			it(`${desc}: Long(${longVal.low}, ${longVal.high}, ${unsigned})`, () => {
				assert.equal(convertLong(longVal, unsigned, Number), longVal.toNumber())
			})
		}
	})

	describe('BigInt conversion', () => {
		for (const [desc, longVal, unsigned] of testCases) {
			it(`${desc}: Long(${longVal.low}, ${longVal.high}, ${unsigned})`, () => {
				assert.equal(convertLong(longVal, unsigned, BigInt), BigInt(longVal.toString()))
			})
		}
	})

	describe('non-Long inputs', () => {
		it('string passthrough', () => {
			assert.equal(convertLong('12345', false, String), '12345')
			assert.equal(convertLong('0', false, String), '0')
		})

		it('number passthrough', () => {
			assert.equal(convertLong(42, false, String), '42')
			assert.equal(convertLong(0, false, String), '0')
			assert.equal(convertLong(-1, false, String), '-1')
		})

		it('omits null and undefined fields', () => {
			const options = { longs: String }
			assert.deepEqual(proto.Message.ImageMessage.toObject({ mediaKeyTimestamp: null }, options), {})
			assert.deepEqual(proto.Message.ImageMessage.toObject({ mediaKeyTimestamp: undefined }, options), {})
		})

		it('object without low/high', () => {
			assert.equal(convertLong({ foo: 'bar' }, false, String), '[object Object]')
		})
	})

	describe('fuzz: random Long values', () => {
		for (const unsigned of [true, false]) {
			it(`100 random ${unsigned ? 'unsigned' : 'signed'} values match`, () => {
				for (let i = 0; i < 100; i++) {
					const low = (Math.random() * 0xffffffff) | 0
					const high = (Math.random() * 0xffffffff) | 0
					const longVal = Long.fromBits(low, high, unsigned)
					assert.equal(convertLong(longVal, unsigned, String), longVal.toString())
				}
			})
		}
	})
})
