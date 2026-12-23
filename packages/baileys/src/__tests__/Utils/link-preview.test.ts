import { Boom } from '@hapi/boom'
import { afterEach, describe, expect, it, jest } from '@jest/globals'
import * as Crypto from 'crypto'
import { promises as dns } from 'dns'
import { EventEmitter } from 'events'
import { promises as fs } from 'fs'
import http, { createServer } from 'http'
import type { AddressInfo } from 'net'
import { PassThrough } from 'stream'
import { deflateSync, gzipSync } from 'zlib'
import { MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP } from '../../Defaults'
import type { WAMediaUploadFunction } from '../../Types'
import { assertPublicHttpUrl, getUrlInfo } from '../../Utils/link-preview'
import { generateWAMessageContent } from '../../Utils/messages'
import { getMediaKeys, hkdfInfoKey } from '../../Utils/messages-media'
import { pretendRuntime } from '../TestUtils/runtime'

// public addresses as literals, so the tests do not depend on DNS
const PUBLIC_PAGE = 'http://93.184.215.14/article'
const PUBLIC_IMAGE = 'http://93.184.215.14/image.png'

const html = (image: string) =>
	new Response(
		`<html><head><title>Article</title><meta property="og:title" content="Article">` +
			`<meta property="og:image" content="${image}"></head><body></body></html>`,
		{ status: 200, headers: { 'content-type': 'text/html' } }
	)

const fetchedUrls = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => String(call[0]))

describe('assertPublicHttpUrl', () => {
	it.each([
		'http://127.0.0.1/',
		'http://10.1.2.3/',
		'http://172.16.0.1/',
		'http://192.168.1.1/',
		'http://169.254.169.254/latest/meta-data',
		'http://100.64.0.1/',
		'http://0.0.0.0/',
		'http://[::1]/',
		'http://[fd00::1]/',
		'http://[fe80::1]/',
		'http://[::ffff:127.0.0.1]/',
		'http://[::7f00:1]/',
		'http://[fec0::1]/',
		'http://[64:ff9b:1::a9fe:a9fe]/',
		'http://[::ffff:0:7f00:1]/',
		'http://[3fff::1]/'
	])('rejects %s', async url => {
		await expect(assertPublicHttpUrl(url)).rejects.toThrow('public address')
	})

	it('rejects a host name that resolves to loopback', async () => {
		const lookup = jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never)
		try {
			await expect(assertPublicHttpUrl('http://localhost:8080/')).rejects.toThrow('public address')
		} finally {
			lookup.mockRestore()
		}
	})

	it.each(['file:///etc/passwd', 'ftp://93.184.215.14/', 'not a url'])('rejects %s', async url => {
		await expect(assertPublicHttpUrl(url)).rejects.toThrow()
	})

	it.each([
		'http://alice:hunter2@93.184.215.14/',
		'http://alice@93.184.215.14/',
		'https://alice:@93.184.215.14/',
		'http://93.184.215.14:0/',
		'https://93.184.215.14:0/'
	])('rejects userinfo or port 0 in %s without echoing it', async url => {
		const error = await assertPublicHttpUrl(url).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('hunter2')
		expect(error.message).not.toContain('alice')
	})

	it('accepts a public address', async () => {
		await expect(assertPublicHttpUrl('https://93.184.215.14/')).resolves.toBe('93.184.215.14')
		await expect(assertPublicHttpUrl('https://[2606:4700:4700::1111]/')).resolves.toBe('2606:4700:4700::1111')
	})
})

describe('getUrlInfo address checks', () => {
	// asserts what Node's fetch is given; http-request.test.ts covers dispatchers on Bun
	pretendRuntime(undefined)

	// a dispatcher sends requests through fetch, which these tests mock
	const viaFetch = (dispatcher: unknown = {}) => ({
		thumbnailWidth: 192,
		fetchOpts: { timeout: 3000, dispatcher } as never
	})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('does not fetch a host from the message text that resolves to a private address', async () => {
		const lookupSpy = jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.7', family: 4 }] as never)
		const fetchSpy = jest.spyOn(globalThis, 'fetch')
		const requestSpy = jest.spyOn(http, 'request')

		await expect(getUrlInfo('http://internal.example.com/admin')).rejects.toThrow('public address')
		await expect(getUrlInfo('https://internal.example.com/admin', viaFetch())).rejects.toThrow('public address')
		expect(lookupSpy.mock.calls[0]?.[0]).toBe('internal.example.com')
		expect(fetchSpy).not.toHaveBeenCalled()
		expect(requestSpy).not.toHaveBeenCalled()
	})

	it('rejects a host that resolves to both public and private addresses', async () => {
		jest.spyOn(dns, 'lookup').mockResolvedValue([
			{ address: '93.184.215.14', family: 4 },
			{ address: '127.0.0.1', family: 4 }
		] as never)

		await expect(assertPublicHttpUrl('https://mixed.example.com/')).rejects.toThrow('public address')
	})

	it('checks the address again when connecting, so DNS rebinding is refused', async () => {
		const server = createServer((_, res) => res.end('<html><head><title>internal</title></head></html>'))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as AddressInfo
		let requestsSeen = 0
		server.on('request', () => requestsSeen++)
		// first answer (the pre-check) is public, the second (the connection) is loopback
		jest
			.spyOn(dns, 'lookup')
			.mockResolvedValueOnce([{ address: '93.184.215.14', family: 4 }] as never)
			.mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never)

		try {
			await expect(getUrlInfo(`http://rebind.example.com:${port}/`)).rejects.toThrow('public address')
			expect(requestsSeen).toBe(0)
		} finally {
			server.close()
		}
	})

	it('does not follow a redirect to a private address', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:6379/' } }))

		await expect(getUrlInfo(PUBLIC_PAGE, viaFetch())).rejects.toThrow('public address')
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE])
	})

	it('follows redirects to other public hosts', async () => {
		const SHORT_LINK = 'http://93.184.215.15/abc'
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://93.184.215.16/x' } }))
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: PUBLIC_PAGE } }))
			.mockResolvedValueOnce(html(''))

		const info = await getUrlInfo(SHORT_LINK, viaFetch())
		expect(info?.title).toBe('Article')
		expect(info?.['canonical-url']).toBe(PUBLIC_PAGE)
		expect(fetchedUrls(fetchSpy)).toEqual([SHORT_LINK, 'https://93.184.215.16/x', PUBLIC_PAGE])
	})

	it('stops after too many redirects', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(null, { status: 302, headers: { location: PUBLIC_PAGE } }))

		await expect(getUrlInfo(PUBLIC_PAGE, viaFetch())).rejects.toThrow('Too many redirects')
	})

	it('does not fetch a preview image on a private address', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(html('http://127.0.0.1/secret.png'))

		const info = await getUrlInfo(PUBLIC_PAGE, viaFetch())
		expect(info?.title).toBe('Article')
		expect(info?.jpegThumbnail).toBeUndefined()
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE])
	})

	it('does not follow an image redirect to a private address', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'http://10.0.0.5/x.png' } }))

		const info = await getUrlInfo(PUBLIC_PAGE, viaFetch())
		expect(info?.jpegThumbnail).toBeUndefined()
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE, PUBLIC_IMAGE])
	})

	it('keeps the text preview when the high quality image cannot be fetched', async () => {
		jest.spyOn(globalThis, 'fetch').mockResolvedValue(html('http://127.0.0.1/secret.png'))
		const uploadImage = jest.fn()

		const info = await getUrlInfo(PUBLIC_PAGE, { ...viaFetch(), uploadImage: uploadImage as never })
		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(uploadImage).not.toHaveBeenCalled()
	})
})

describe('getUrlInfo request handling', () => {
	// asserts what Node's fetch is given; http-request.test.ts covers dispatchers on Bun
	pretendRuntime(undefined)

	const viaFetch = (fetchOpts: Record<string, unknown> = {}) => ({
		thumbnailWidth: 192,
		fetchOpts: { timeout: 3000, dispatcher: {}, ...fetchOpts } as never
	})
	const CREDENTIALS = { authorization: 'Bearer secret', cookie: 'sid=1', 'proxy-authorization': 'Basic x' }
	/** which of the CREDENTIALS headers each request carried: 'all', 'none' or a partial list */
	const sentHeaders = (spy: { mock: { calls: unknown[][] } }) =>
		spy.mock.calls.map(call => {
			const headers = new Headers((call[1] as RequestInit).headers)
			const sent = Object.keys(CREDENTIALS).filter(name => headers.has(name))
			return sent.length === Object.keys(CREDENTIALS).length ? 'all' : sent.length ? sent.join(',') : 'none'
		})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('does not send credentials to a redirect on another origin', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/moved' } }))
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://93.184.215.16/x' } }))
			.mockResolvedValueOnce(html(''))

		await getUrlInfo(PUBLIC_PAGE, viaFetch({ headers: CREDENTIALS }))
		expect(sentHeaders(fetchSpy)).toEqual(['all', 'all', 'none'])
	})

	it('does not restore credentials when a preview chain returns to the first origin', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://93.184.215.16/x' } }))
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: PUBLIC_PAGE } }))
			.mockResolvedValueOnce(html(''))

		await getUrlInfo(PUBLIC_PAGE, viaFetch({ headers: CREDENTIALS }))
		expect(sentHeaders(fetchSpy)).toEqual(['all', 'none', 'none'])
	})

	it('only sends credentials to a thumbnail on the page origin', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html('http://93.184.215.20/image.png'))
			.mockResolvedValueOnce(new Response(new Uint8Array(1)))
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(new Uint8Array(1)))

		const opts = viaFetch({ headers: CREDENTIALS })
		await getUrlInfo(PUBLIC_PAGE, opts)
		await getUrlInfo(PUBLIC_PAGE, opts)
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE, 'http://93.184.215.20/image.png', PUBLIC_PAGE, PUBLIC_IMAGE])
		expect(sentHeaders(fetchSpy)).toEqual(['all', 'none', 'all', 'all'])
	})

	it('does not send credentials to a thumbnail on the origin a redirect ended on', async () => {
		const OTHER_PAGE = 'http://93.184.215.16/page'
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: OTHER_PAGE } }))
			.mockResolvedValueOnce(html('http://93.184.215.16/image.png'))
			.mockResolvedValueOnce(new Response(new Uint8Array(1)))

		await getUrlInfo(PUBLIC_PAGE, viaFetch({ headers: { ...CREDENTIALS, 'x-api-key': 'k', 'user-agent': 'ua' } }))
		const sent = fetchSpy.mock.calls.map(call => new Headers((call[1] as RequestInit).headers))
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE, OTHER_PAGE, 'http://93.184.215.16/image.png'])
		expect(sentHeaders(fetchSpy)).toEqual(['all', 'none', 'none'])
		expect(sent.map(h => h.get('x-api-key'))).toEqual(['k', null, null])
		expect(sent.map(h => h.get('user-agent'))).toEqual(['ua', 'ua', 'ua'])
	})

	it('unwraps a redirect that points back through a prefix proxy', async () => {
		const proxyUrl = 'https://proxy.example/'
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/http://93.184.215.16/x' } }))
			.mockResolvedValueOnce(
				new Response(null, { status: 302, headers: { location: `${proxyUrl}http://93.184.215.17/y` } })
			)
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/z' } }))
			.mockResolvedValueOnce(html(''))

		await getUrlInfo(PUBLIC_PAGE, viaFetch({ dispatcher: undefined, proxyUrl }))
		expect(fetchedUrls(fetchSpy)).toEqual([
			proxyUrl + PUBLIC_PAGE,
			`${proxyUrl}http://93.184.215.16/x`,
			`${proxyUrl}http://93.184.215.17/y`,
			`${proxyUrl}http://93.184.215.17/z`
		])
	})

	it('stops waiting for DNS when the timeout passes', async () => {
		const lookup = jest.spyOn(dns, 'lookup').mockReturnValue(new Promise(() => {}) as never)
		const fetchSpy = jest.spyOn(globalThis, 'fetch')
		await expect(getUrlInfo('https://slow-dns.example.com/', viaFetch({ timeout: 50 }))).rejects.toMatchObject({
			name: 'TimeoutError'
		})
		expect(lookup).toHaveBeenCalled()
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	/** replaces http.request with one that answers from `respond` */
	const fakeHttp = (respond: (req: EventEmitter, callback: (res: PassThrough) => void) => void) =>
		jest.spyOn(http, 'request').mockImplementation(((
			_url: unknown,
			_opts: unknown,
			callback: (res: unknown) => void
		) => {
			const req = Object.assign(new EventEmitter(), {
				end: () => setImmediate(() => respond(req, callback as (res: PassThrough) => void))
			})
			return req
		}) as never)

	it('decodes a gzip page on the direct path', async () => {
		fakeHttp((_req, callback) => {
			const res = Object.assign(new PassThrough(), {
				statusCode: 200,
				headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }
			})
			callback(res)
			res.end(gzipSync('<html><head><title>Zipped</title><meta property="og:title" content="Zipped"></head></html>'))
		})

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.title).toBe('Zipped')
	})

	it('decodes a page with stacked content codings on the direct path', async () => {
		fakeHttp((_req, callback) => {
			const res = Object.assign(new PassThrough(), {
				statusCode: 200,
				headers: { 'content-type': 'text/html', 'content-encoding': 'deflate, gzip' }
			})
			callback(res)
			const page = '<html><head><title>Stacked</title><meta property="og:title" content="Stacked"></head></html>'
			res.end(gzipSync(deflateSync(page)))
		})

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.title).toBe('Stacked')
	})

	it('fails on a content coding it cannot decode', async () => {
		fakeHttp((_req, callback) => {
			const res = Object.assign(new PassThrough(), {
				statusCode: 200,
				headers: { 'content-type': 'text/html', 'content-encoding': 'zstd' }
			})
			callback(res)
			res.end('compressed')
		})

		await expect(getUrlInfo(PUBLIC_PAGE)).rejects.toThrow('Unsupported content encoding')
	})

	it('follows a redirect whose body has a coding it cannot decode', async () => {
		let requests = 0
		fakeHttp((_req, callback) => {
			requests++
			const redirect = requests === 1
			const res = Object.assign(new PassThrough(), {
				statusCode: redirect ? 302 : 200,
				headers: redirect ? { location: '/final', 'content-encoding': 'zstd' } : { 'content-type': 'text/html' }
			})
			callback(res)
			res.end(
				redirect
					? 'compressed'
					: '<html><head><title>Final</title><meta property="og:title" content="Final"></head></html>'
			)
		})

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.title).toBe('Final')
		expect(requests).toBe(2)
	})

	it('fails when the connection closes without a response', async () => {
		fakeHttp(req => req.emit('close'))
		await expect(getUrlInfo(PUBLIC_PAGE)).rejects.toThrow('closed without a response')
	})

	it('decodes a quoted charset', async () => {
		fakeHttp((_req, callback) => {
			const res = Object.assign(new PassThrough(), {
				statusCode: 200,
				headers: { 'content-type': 'text/html; charset="windows-1252"' }
			})
			callback(res)
			// "Café" in windows-1252
			res.end(
				Buffer.concat([
					Buffer.from('<html><head><meta property="og:title" content="Caf'),
					Buffer.from([0xe9]),
					Buffer.from('"></head></html>')
				])
			)
		})

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.title).toBe('Café')
	})

	it('does not follow a 304 with a Location', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 304, headers: { location: 'http://93.184.215.16/x' } }))
		await expect(getUrlInfo(PUBLIC_PAGE, viaFetch())).rejects.toThrow('Failed to fetch link preview resource')
	})

	it('goes through fetch when the app installed a proxy as the global dispatcher', async () => {
		const key = Symbol.for('undici.globalDispatcher.1')
		const previous = (globalThis as any)[key]
		class ProxyAgent {}
		;(globalThis as any)[key] = new ProxyAgent()
		const request = jest.spyOn(http, 'request')
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(html(''))
		try {
			const info = await getUrlInfo(PUBLIC_PAGE)
			expect(info?.title).toBe('Article')
			expect(fetchSpy).toHaveBeenCalledTimes(1)
			expect(request).not.toHaveBeenCalled()
		} finally {
			;(globalThis as any)[key] = previous
		}
	})

	it('keeps the text preview when a thumbnail exceeds maxContentLength', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(new Uint8Array(4096)))
		const uploadImage = jest.fn()
		const info = await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch({ maxContentLength: 1024 }),
			uploadImage: uploadImage as never
		})
		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(uploadImage).not.toHaveBeenCalled()
	})

	it('uploads high quality link previews as thumbnail-link with width and height', async () => {
		// valid 1x1 PNG
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))

		const uploadCalls: Array<{ mediaType: string; encBytes: Buffer }> = []
		const uploadImage: WAMediaUploadFunction = async (filePath, { mediaType }) => {
			uploadCalls.push({ mediaType, encBytes: await fs.readFile(filePath) })
			return {
				mediaUrl: 'https://mmg.whatsapp.net/v/t62.36144-24/thumb',
				directPath: '/v/t62.36144-24/thumb'
			}
		}

		const info = await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch(),
			uploadImage
		})

		expect(MEDIA_PATH_MAP['thumbnail-link']).toBe('/mms/thumbnail-link')
		expect(MEDIA_HKDF_KEY_MAPPING['thumbnail-link']).toBe('Link Thumbnail')
		expect(hkdfInfoKey('thumbnail-link')).toBe('WhatsApp Link Thumbnail Keys')
		expect(uploadCalls).toHaveLength(1)
		expect(uploadCalls[0]?.mediaType).toBe('thumbnail-link')
		expect(info?.highQualityThumbnail?.directPath).toBe('/v/t62.36144-24/thumb')
		expect(info?.highQualityThumbnail?.width).toBe(1)
		expect(info?.highQualityThumbnail?.height).toBe(1)

		// verify the uploaded bytes decrypt with thumbnail-link HKDF keys
		const { iv, cipherKey } = await getMediaKeys(info!.highQualityThumbnail!.mediaKey, 'thumbnail-link')
		const encPayload = uploadCalls[0]!.encBytes.subarray(0, -10)
		const decipher = Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv)
		const decrypted = Buffer.concat([decipher.update(encPayload), decipher.final()])
		expect(decrypted).toEqual(png)

		const msg = await generateWAMessageContent({ text: PUBLIC_PAGE, linkPreview: info }, { upload: uploadImage })
		expect(msg.extendedTextMessage?.thumbnailDirectPath).toBe('/v/t62.36144-24/thumb')
		expect(msg.extendedTextMessage?.thumbnailWidth).toBe(1)
		expect(msg.extendedTextMessage?.thumbnailHeight).toBe(1)
		expect(msg.extendedTextMessage?.mediaKey).toBeTruthy()
		expect(msg.extendedTextMessage?.thumbnailSha256).toBeTruthy()
		expect(msg.extendedTextMessage?.thumbnailEncSha256).toBeTruthy()
	})

	it('drops highQualityThumbnail when the upload returns no usable direct path', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		let seenTimeout: number | undefined
		const uploadImage: WAMediaUploadFunction = async (_filePath, opts) => {
			seenTimeout = opts.timeoutMs
			return { mediaUrl: 'https://mmg.whatsapp.net/thumb', directPath: '/..' }
		}

		const info = await getUrlInfo(PUBLIC_PAGE, { ...viaFetch({ timeout: 4321 }), uploadImage })

		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(seenTimeout).toBe(4321)
	})

	it('drops highQualityThumbnail when image dimensions cannot be determined', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(Buffer.from('not an image')))

		const uploadImage: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.36144-24/thumb',
			directPath: '/v/t62.36144-24/thumb'
		})

		const info = await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch(),
			uploadImage
		})

		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(info?.jpegThumbnail).toBeUndefined()
	})

	it('passes an explicit media upload timeout to the thumbnail upload', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		let seenTimeout: number | undefined
		const uploadImage: WAMediaUploadFunction = async (_filePath, opts) => {
			seenTimeout = opts.timeoutMs
			return { mediaUrl: 'https://mmg.whatsapp.net/thumb', directPath: '/thumb' }
		}

		await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch({ timeout: 4321 }),
			uploadImage,
			mediaUploadTimeoutMs: 1234
		})

		expect(seenTimeout).toBe(1234)
	})

	it('logs a thumbnail failure without the page url or the raw error', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		const debugObjects: unknown[] = []
		const capture =
			(channel: string) =>
			(...args: unknown[]) =>
				debugObjects.push([channel, ...args])
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: capture('trace'),
			debug: capture('debug'),
			info: capture('info'),
			warn: capture('warn'),
			error: capture('error')
		}
		const uploadImage: WAMediaUploadFunction = async () => {
			throw Object.assign(new Boom('refused auth=secret-token', { statusCode: 413, data: { status: 413 } }), {
				name: 'auth=secret-token',
				code: 'auth=secret-token'
			})
		}

		const info = await getUrlInfo(PUBLIC_PAGE, { ...viaFetch(), uploadImage, logger: logger })

		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(debugObjects).toContainEqual([
			'debug',
			{ errorName: 'auth=[redacted]', errorStatus: 413, errorCode: 'auth=[redacted]' },
			'error in generating thumbnail'
		])
		expect(JSON.stringify(debugObjects)).not.toContain('secret-token')
		expect(JSON.stringify(debugObjects)).not.toContain(PUBLIC_PAGE)
	})
	it('passes an explicit zero media upload timeout through, and survives a throwing logger', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		let seenTimeout: number | undefined = -1
		const uploadImage: WAMediaUploadFunction = async (_filePath, opts) => {
			seenTimeout = opts.timeoutMs
			throw new Error('refused auth=secret-token')
		}

		const logger = {
			level: 'silent',
			child: () => logger,
			trace: () => {
				throw new Error('logger boom')
			},
			debug: () => {
				throw new Error('logger boom')
			},
			info: () => {
				throw new Error('logger boom')
			},
			warn: () => {
				throw new Error('logger boom')
			},
			error: () => {
				throw new Error('logger boom')
			}
		}

		const info = await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch({ timeout: 4321 }),
			uploadImage,
			mediaUploadTimeoutMs: 0,
			logger: logger
		})

		expect(seenTimeout).toBe(0)
		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
	})

	it.each([
		[0.5, 1],
		[1234.2, 1235],
		[3_000_000_000, 2_147_483_647]
	])('normalizes a media upload timeout of %s to %s', async (given, expected) => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		let seenTimeout: number | undefined
		const uploadImage: WAMediaUploadFunction = async (_filePath, opts) => {
			seenTimeout = opts.timeoutMs
			return { mediaUrl: 'https://mmg.whatsapp.net/thumb', directPath: '/thumb' }
		}

		const info = await getUrlInfo(PUBLIC_PAGE, { ...viaFetch(), uploadImage, mediaUploadTimeoutMs: given })

		expect(seenTimeout).toBe(expected)
		expect(info?.title).toBe('Article')
	})

	it('treats a maxContentLength of 0 as refusing every thumbnail byte', async () => {
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(png, { headers: { 'content-type': 'image/png' } }))
		const uploadImage = jest.fn()
		const info = await getUrlInfo(PUBLIC_PAGE, {
			...viaFetch({ maxContentLength: 0 }),
			uploadImage: uploadImage as never
		})

		expect(info?.title).toBe('Article')
		expect(info?.highQualityThumbnail).toBeUndefined()
		expect(uploadImage).not.toHaveBeenCalled()
	})

	it('refuses a stacked coding it cannot decode without echoing it or piping a decoder', async () => {
		let responseBody: PassThrough | undefined
		fakeHttp((_req, callback) => {
			const res = Object.assign(new PassThrough(), {
				statusCode: 200,
				headers: { 'content-type': 'text/html', 'content-encoding': 'secretcoding, gzip' }
			})
			responseBody = res
			callback(res)
			res.end(gzipSync('<html><head><title>Zipped</title></head></html>'))
		})

		const error = await getUrlInfo(PUBLIC_PAGE).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(415)
		expect(error.message).toBe('Unsupported content encoding for link preview')
		expect(error.message).not.toContain('secretcoding')
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(responseBody?.destroyed).toBe(true)
	})
})

describe('getUrlInfo option guards', () => {
	it('maps a throwing thumbnailWidth getter to a Boom, not raw', async () => {
		const opts = { fetchOpts: { timeout: 3000 } }
		Object.defineProperty(opts, 'thumbnailWidth', {
			get: () => {
				throw new Error('width boom ZXQ9W8E7R6T5')
			}
		})
		const error = await getUrlInfo('https://example.com/article', opts as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.message).not.toContain('ZXQ9W8E7R6T5')
	})

	it('maps invalid preview headers to a Boom, not raw', async () => {
		const error = await getUrlInfo('https://example.com/article', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000, headers: { 'bad header': 'x' } }
		} as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it.each(['http://../', 'http://./', 'http://.example.com/', 'http://example..com/'])(
		'rejects an empty-label host in %s as a Boom',
		async url => {
			const error = await assertPublicHttpUrl(url).catch(e => e)

			expect(error).toBeInstanceOf(Boom)
			expect(error.output.statusCode).toBe(400)
		}
	)

	it('maps a throwing isBoom getter on the options error to a Boom, not raw', async () => {
		const opts = { thumbnailWidth: 192 }
		Object.defineProperty(opts, 'fetchOpts', {
			get: () => {
				const failure = new Error('options boom secret-token')
				Object.defineProperty(failure, 'isBoom', {
					get: () => {
						throw new Error('isBoom boom secret-token')
					}
				})
				throw failure
			}
		})
		const error = await getUrlInfo('https://example.com/article', opts as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it('maps a fetchOpts getter throwing its own Boom to invalid options, not raw', async () => {
		const opts = { thumbnailWidth: 192 }
		Object.defineProperty(opts, 'fetchOpts', {
			get: () => {
				throw new Boom('secret-token', { statusCode: 418, data: { secret: 'secret-token' } })
			}
		})
		const error = await getUrlInfo('https://example.com/article', opts as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).toBe('Invalid link preview options')
		expect(JSON.stringify(error.data ?? {})).not.toContain('secret-token')
	})

	it.each([
		{ fetchOpts: { proxyUrl: { toString: () => 'https://proxy.example/' } } },
		{ fetchOpts: { maxContentLength: '1024' } },
		{ fetchOpts: { maxContentLength: Number.NaN } },
		{ fetchOpts: { maxContentLength: -1 } }
	])('refuses non-scalar fetch options %j instead of coercing them', async opts => {
		const error = await getUrlInfo('https://example.com/article', opts as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).toBe('Invalid link preview options')
	})
})
