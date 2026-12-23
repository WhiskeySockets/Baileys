import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import type { WAMediaUploadFunction } from '../../Types'
import * as generics from '../../Utils/generics'
import type { ILogger } from '../../Utils/logger'

/** Set to plant a temp file at the path the next upload will choose */
let plantedId: string | undefined
jest.unstable_mockModule('../../Utils/generics', () => ({
	...generics,
	generateMessageIDV2: (userId?: string) => plantedId ?? generics.generateMessageIDV2(userId)
}))

const { toProductGraphQLInput, uploadingNecessaryImages } = await import('../../Utils/business')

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

	it('reports a temp-file removal failure through the guarded logger, not the console', async () => {
		const warns: unknown[][] = []
		const logger: ILogger = {
			level: 'silent',
			child: () => logger,
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: (...args: unknown[]) => {
				warns.push(args)
				throw new Error('logger boom')
			},
			error: () => {}
		}
		let capturedPath = ''
		const upload: WAMediaUploadFunction = async filePath => {
			capturedPath = filePath
			await fs.unlink(filePath)
			await fs.mkdir(filePath)
			return { mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/catalog.jpg', directPath: '/v/catalog.jpg' }
		}

		const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {})

		try {
			const result = await uploadingNecessaryImages([Buffer.from('img')], upload, 30_000, logger)

			expect(result).toEqual([{ url: 'https://mmg.whatsapp.net/v/catalog.jpg' }])
			expect(consoleLog).not.toHaveBeenCalled()
			expect(warns).toHaveLength(1)
			expect(warns[0]![0]).toEqual({ errorName: 'Error', errorStatus: undefined, errorCode: 'EISDIR' })
			expect(String(warns[0]![1])).not.toContain(capturedPath)
		} finally {
			consoleLog.mockRestore()
			await fs.rmdir(capturedPath).catch(() => {})
		}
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

	it('leaves no temp file when the source fails before the file opens', async () => {
		const imgFiles = async () => (await fs.readdir(tmpdir())).filter(name => name.startsWith('img3EB0'))
		const before = new Set(await imgFiles())
		const failingStream = new Readable({
			read() {
				this.destroy(new Error('stream broke early'))
			}
		})
		const upload: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/unused.jpg',
			directPath: '/v/t62.7161-24/unused.jpg'
		})

		await expect(uploadingNecessaryImages([{ stream: failingStream }], upload)).rejects.toThrow('stream broke early')
		// a file created after the cleanup check would show up here
		await new Promise(resolve => setTimeout(resolve, 50))
		expect((await imgFiles()).filter(name => !before.has(name))).toEqual([])
	})

	it('refuses a planted temp file and leaves it intact', async () => {
		plantedId = '3EB0PLANTEDPLANTED12'
		const plantedPath = join(tmpdir(), 'img' + plantedId)
		await fs.writeFile(plantedPath, 'planted')
		const upload: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/unused.jpg',
			directPath: '/v/t62.7161-24/unused.jpg'
		})
		try {
			await expect(uploadingNecessaryImages([Buffer.from('catalog-image-bytes')], upload)).rejects.toMatchObject({
				code: 'EEXIST'
			})
			expect(await fs.readFile(plantedPath, 'utf8')).toBe('planted')
		} finally {
			plantedId = undefined
			await fs.unlink(plantedPath).catch(() => {})
		}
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

	it('rejects a product image upload without a usable direct path', async () => {
		const upload: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/catalog.jpg',
			directPath: '/..'
		})

		await expect(uploadingNecessaryImages([Buffer.from('catalog-image-bytes')], upload)).rejects.toMatchObject({
			output: { statusCode: 502 }
		})
	})

	it('rejects a product image upload whose directPath getter throws', async () => {
		const upload: WAMediaUploadFunction = async () =>
			Object.defineProperty({ mediaUrl: 'https://mmg.whatsapp.net/catalog.jpg' }, 'directPath', {
				get() {
					throw new Error('broken getter')
				}
			})

		await expect(uploadingNecessaryImages([Buffer.from('catalog-image-bytes')], upload)).rejects.toMatchObject({
			output: { statusCode: 502 }
		})
	})

	it('does not treat a lookalike host as already hosted', async () => {
		let called = false
		const upload: WAMediaUploadFunction = async () => {
			called = true
			return { directPath: '/v/t62.7161-24/catalog.jpg' }
		}

		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('catalog-image-bytes'))
		try {
			const result = await uploadingNecessaryImages(
				[{ url: 'https://mmg.whatsapp.net.evil.example/catalog.jpg' }],
				upload
			)

			expect(called).toBe(true)
			expect(result[0]?.url).toContain('mmg.whatsapp.net/v/')
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('maps a throwing product name getter to a Boom, not raw', () => {
		const product = { images: [] }
		Object.defineProperty(product, 'name', {
			get: () => {
				throw new Error('name boom secret-token')
			}
		})
		let error: unknown
		try {
			toProductGraphQLInput(product as never)
		} catch (e) {
			error = e
		}

		expect((error as Error).message).toBe('Invalid product')
		expect((error as Error).message).not.toContain('secret-token')
	})

	it('does not let a throwing isBoom getter escape the product snapshot guard', () => {
		const failure = {}
		Object.defineProperty(failure, 'isBoom', {
			get: () => {
				throw new Error('isBoom secret-token')
			}
		})
		const product = { images: [] }
		Object.defineProperty(product, 'name', {
			get: () => {
				throw failure
			}
		})
		let error: unknown
		try {
			toProductGraphQLInput(product as never)
		} catch (e) {
			error = e
		}

		expect((error as Error).message).toBe('Invalid product')
	})

	it.each([
		'https://mmg.whatsapp.net',
		'https://mmg.whatsapp.net/',
		'https://mmg.whatsapp.net\\v\\x.jpg',
		'https://@mmg.whatsapp.net/v/x.jpg',
		'https://mmg.whatsapp.net:8443/v/x.jpg',
		' https://mmg.whatsapp.net/v/x.jpg ',
		'https://mmg.whatsapp.net/v/x\u200d.jpg'
	])('does not treat %s as an already-hosted product image', async url => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('download attempted'))
		try {
			const upload = jest.fn(async () => ({ directPath: '/v/x.jpg' }))
			await expect(uploadingNecessaryImages([{ url } as never], upload as never)).rejects.toThrow()
			expect(upload).not.toHaveBeenCalled()
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('keeps an already-hosted product image on the default https port', async () => {
		const upload = jest.fn(async () => ({ directPath: '/v/x.jpg' }))
		const result = await uploadingNecessaryImages(
			[{ url: 'https://mmg.whatsapp.net:443/v/x.jpg' } as never],
			upload as never
		)
		expect(result).toEqual([{ url: 'https://mmg.whatsapp.net:443/v/x.jpg' }])
		expect(upload).not.toHaveBeenCalled()
	})
})
