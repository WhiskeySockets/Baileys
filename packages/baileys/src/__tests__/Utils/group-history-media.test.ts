import { createCipheriv, createHash, createHmac, randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP } from '../../Defaults'
import { hkdf } from '../../Utils/crypto'
import { encryptedStream, getMediaKeys, hkdfInfoKey } from '../../Utils/messages-media'

describe('group-history media type', () => {
	it('uses the bare "Group History" HKDF info, as WAWebCryptoMediaTypeInfo does', () => {
		expect(hkdfInfoKey('group-history')).toBe('Group History')
		expect(MEDIA_HKDF_KEY_MAPPING['group-history']).toBe('Group History')
	})

	it('keeps the WhatsApp ... Keys wrapper for the other types', () => {
		expect(hkdfInfoKey('image')).toBe('WhatsApp Image Keys')
		expect(hkdfInfoKey('md-msg-hist')).toBe('WhatsApp History Keys')
	})

	it('uploads to /mms/group-history', () => {
		expect(MEDIA_PATH_MAP['group-history']).toBe('/mms/group-history')
	})

	it('derives the keys from HKDF(mediaKey, 112, "Group History")', async () => {
		const mediaKey = randomBytes(32)
		const expanded = hkdf(mediaKey, 112, { info: 'Group History' })
		const keys = await getMediaKeys(mediaKey, 'group-history')
		expect(Buffer.from(keys.iv)).toEqual(Buffer.from(expanded.subarray(0, 16)))
		expect(Buffer.from(keys.cipherKey)).toEqual(Buffer.from(expanded.subarray(16, 48)))
		expect(Buffer.from(keys.macKey!)).toEqual(Buffer.from(expanded.subarray(48, 80)))
	})

	it('encrypts a bundle the way WhatsApp expects (AES-256-CBC + 10 byte HMAC)', async () => {
		const plaintext = randomBytes(1000)
		const { encFilePath, mediaKey, fileSha256, fileEncSha256 } = await encryptedStream(plaintext, 'group-history')
		try {
			const enc = await fs.readFile(encFilePath)
			const expanded = hkdf(mediaKey, 112, { info: 'Group History' })
			const iv = expanded.subarray(0, 16)
			const cipherKey = expanded.subarray(16, 48)
			const macKey = expanded.subarray(48, 80)
			const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
			const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
			const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10)
			expect(enc).toEqual(Buffer.concat([ciphertext, mac]))
			expect(Buffer.from(fileSha256)).toEqual(createHash('sha256').update(plaintext).digest())
			expect(Buffer.from(fileEncSha256)).toEqual(createHash('sha256').update(enc).digest())
		} finally {
			await fs.unlink(encFilePath).catch(() => {})
		}
	})
})
