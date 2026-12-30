import { hkdf as coreHkdf } from 'baileys-core'
import { aesDecryptGCM, aesEncryptGCM, hkdf } from '../../Utils/crypto'

describe('aesDecryptGCM', () => {
	const key = Buffer.alloc(32, 0x11)
	const iv = Buffer.alloc(12, 0x22)
	const aad = Buffer.from('aad-context')

	it('round-trips non-empty and empty plaintexts', () => {
		for (const plaintext of [Buffer.from('hello whatsapp'), Buffer.alloc(0)]) {
			const sealed = aesEncryptGCM(plaintext, key, iv, aad)
			expect(aesDecryptGCM(sealed, key, iv, aad)).toEqual(plaintext)
		}
	})

	it('rejects inputs shorter than the 16-byte GCM authentication tag', () => {
		const sealed = aesEncryptGCM(Buffer.from('12345678'), key, iv, aad)
		// 8-byte ciphertext + 4-byte truncated tag (12 bytes total): previously accepted via negative slice
		const truncated4ByteTag = Buffer.concat([sealed.subarray(0, 8), sealed.subarray(8, 12)])
		expect(() => aesDecryptGCM(truncated4ByteTag, key, iv, aad)).toThrow(/at least 16 bytes/)

		const emptySealed = aesEncryptGCM(Buffer.alloc(0), key, iv, aad)
		expect(() => aesDecryptGCM(emptySealed.subarray(0, 12), key, iv, aad)).toThrow(/at least 16 bytes/)
		expect(() => aesDecryptGCM(emptySealed.subarray(0, 8), key, iv, aad)).toThrow(/at least 16 bytes/)
		expect(() => aesDecryptGCM(emptySealed.subarray(0, 4), key, iv, aad)).toThrow(/at least 16 bytes/)
		expect(() => aesDecryptGCM(Buffer.alloc(0), key, iv, aad)).toThrow(/at least 16 bytes/)
	})

	it('rejects a tampered authentication tag', () => {
		const sealed = aesEncryptGCM(Buffer.from('secret'), key, iv, aad)
		sealed[sealed.length - 1]! ^= 0x01
		expect(() => aesDecryptGCM(sealed, key, iv, aad)).toThrow()
	})
})

describe('hkdf', () => {
	const pool = Uint8Array.from({ length: 96 }, (_, i) => i * 7)
	const key = pool.subarray(13, 45)
	const detached = new Uint8Array(32)
	structuredClone(detached.buffer, { transfer: [detached.buffer] })
	const outcome = (derive: typeof coreHkdf, args: unknown[]) => {
		try {
			return Buffer.from(derive(...(args as Parameters<typeof coreHkdf>))).toString('hex')
		} catch (error) {
			return String(error)
		}
	}

	it.each<[string, unknown[]]>([
		['no salt', [key, 112, { info: 'WhatsApp Image Keys' }]],
		['a salt from a larger buffer', [key, 64, { salt: pool.subarray(50, 82), info: '' }]],
		['null and empty values', [new Uint8Array(0), 32, { salt: null, info: null }]],
		['info with non-ASCII text and a lone surrogate', [key, 32, { info: 'é😀\ud800' }]],
		['more than 1024 bytes of info', [key, 32, { info: 'x'.repeat(2000) }]],
		['the longest output', [key, 8160, {}]],
		['no output', [key, 0, {}]],
		['too much output', [key, 8161, {}]],
		['a fractional length', [key, 32.5, {}]],
		['no options', [key, 32]],
		['null as options', [key, 32, null]],
		['a detached salt', [key, 32, { salt: detached }]],
		['a salt of the wrong type', [key, 32, { salt: 'salt' }]],
		['info of the wrong type', [key, 32, { info: 5 }]]
	])('gives what the core gives: %s', (_, args) => {
		expect(outcome(hkdf, args)).toBe(outcome(coreHkdf, args))
	})
})
