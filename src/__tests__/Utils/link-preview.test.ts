import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { promises as dns } from 'dns'
import http, { createServer } from 'http'
import type { AddressInfo } from 'net'
import { assertPublicHttpUrl, getUrlInfo } from '../../Utils/link-preview'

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
		'http://localhost:8080/',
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
		'http://[::ffff:0:7f00:1]/'
	])('rejects %s', async url => {
		await expect(assertPublicHttpUrl(url)).rejects.toThrow('public address')
	})

	it.each(['file:///etc/passwd', 'ftp://93.184.215.14/', 'not a url'])('rejects %s', async url => {
		await expect(assertPublicHttpUrl(url)).rejects.toThrow()
	})

	it('accepts a public address', async () => {
		await expect(assertPublicHttpUrl('https://93.184.215.14/')).resolves.toBe('93.184.215.14')
		await expect(assertPublicHttpUrl('https://[2606:4700:4700::1111]/')).resolves.toBe('2606:4700:4700::1111')
	})
})

describe('getUrlInfo address checks', () => {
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
