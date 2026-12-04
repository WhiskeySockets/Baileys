import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { promises as dns } from 'dns'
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
		'http://[::ffff:127.0.0.1]/'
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
	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('does not fetch a host from the message text that resolves to a private address', async () => {
		const lookupSpy = jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.7', family: 4 }] as never)
		const fetchSpy = jest.spyOn(globalThis, 'fetch')

		await expect(getUrlInfo('https://internal.example.com/admin')).rejects.toThrow('public address')
		expect(lookupSpy.mock.calls[0]?.[0]).toBe('internal.example.com')
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('rejects a host that resolves to both public and private addresses', async () => {
		jest.spyOn(dns, 'lookup').mockResolvedValue([
			{ address: '93.184.215.14', family: 4 },
			{ address: '127.0.0.1', family: 4 }
		] as never)

		await expect(assertPublicHttpUrl('https://mixed.example.com/')).rejects.toThrow('public address')
	})

	it('does not follow a redirect to a private address', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:6379/' } }))

		await expect(getUrlInfo(PUBLIC_PAGE)).rejects.toThrow()
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE])
	})

	it('does not fetch a preview image on a private address', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(html('http://127.0.0.1/secret.png'))

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.title).toBe('Article')
		expect(info?.jpegThumbnail).toBeUndefined()
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE])
	})

	it('does not follow an image redirect to a private address', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(html(PUBLIC_IMAGE))
			.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'http://10.0.0.5/x.png' } }))

		const info = await getUrlInfo(PUBLIC_PAGE)
		expect(info?.jpegThumbnail).toBeUndefined()
		expect(fetchedUrls(fetchSpy)).toEqual([PUBLIC_PAGE, PUBLIC_IMAGE])
	})
})
