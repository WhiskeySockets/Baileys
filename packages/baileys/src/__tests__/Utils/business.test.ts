import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { Readable } from 'stream'
import type { WAMediaUploadFunction } from '../../Types'
import { uploadingNecessaryImages } from '../../Utils/business'

describe('uploadingNecessaryImages', () => {
	it('flushes the full image payload to disk before calling waUploadToServer and removes the temp file', async () => {
		const chunkCount = 64
		const chunkSize = 64 * 1024
		const chunks = Array.from({ length: chunkCount }, (_, i) => Buffer.alloc(chunkSize, i & 0xff))
		const payload = Buffer.concat(chunks)
		const expectedSha = createHash('sha256').update(payload).digest('base64')
		let capturedPath = ''
		let uploadedBytes = Buffer.alloc(0)
		let capturedSha = ''

		const upload: WAMediaUploadFunction = async (filePath, opts) => {
			capturedPath = filePath
			capturedSha = opts.fileEncSha256B64
			uploadedBytes = await fs.readFile(filePath)
			return {
				mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/catalog.jpg',
				directPath: '/v/t62.7161-24/catalog.jpg'
			}
		}

		const result = await uploadingNecessaryImages([{ stream: Readable.from(chunks) }], upload)

		expect(capturedSha).toBe(expectedSha)
		expect(uploadedBytes.length).toBe(payload.length)
		expect(uploadedBytes.equals(payload)).toBe(true)
		expect(result).toEqual([{ url: 'https://mmg.whatsapp.net/v/t62.7161-24/catalog.jpg' }])
		await expect(fs.access(capturedPath)).rejects.toThrow()
	})

	it('cleans up the temp file when waUploadToServer rejects', async () => {
		const payload = Buffer.from('catalog-image-bytes')
		let capturedPath = ''

		const upload: WAMediaUploadFunction = async filePath => {
			capturedPath = filePath
			throw new Error('upload failed')
		}

		await expect(uploadingNecessaryImages([payload], upload)).rejects.toThrow('upload failed')
		expect(capturedPath).not.toBe('')
		await expect(fs.access(capturedPath)).rejects.toThrow()
	})

	it('cleans up and propagates errors when the input stream fails', async () => {
		const failingStream = new Readable({
			read() {
				this.push(Buffer.from('partial'))
				this.destroy(new Error('stream broke'))
			}
		})

		const upload: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/unused.jpg',
			directPath: '/v/t62.7161-24/unused.jpg'
		})

		await expect(uploadingNecessaryImages([{ stream: failingStream }], upload)).rejects.toThrow('stream broke')
	})

	it('skips uploading URLs already hosted on .whatsapp.net', async () => {
		let called = false
		const upload: WAMediaUploadFunction = async () => {
			called = true
			return { mediaUrl: '', directPath: '' }
		}

		const existingUrl = 'https://mmg.whatsapp.net/v/t62.7161-24/already-uploaded.jpg'
		const result = await uploadingNecessaryImages([{ url: existingUrl }], upload)

		expect(called).toBe(false)
		expect(result).toEqual([{ url: existingUrl }])
	})
})
