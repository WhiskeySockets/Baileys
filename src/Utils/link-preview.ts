import { Boom } from '@hapi/boom'
import { promises as dns } from 'dns'
import { BlockList, isIP } from 'net'
import { Readable } from 'stream'
import type { WAMediaUploadFunction, WAUrlInfo } from '../Types'
import type { ILogger } from './logger'
import { prepareWAMessageMedia } from './messages'
import { extractImageThumb } from './messages-media'

const THUMBNAIL_WIDTH_PX = 192
const MAX_PREVIEW_REDIRECTS = 3

/** Addresses a link preview must never reach: loopback, private, link-local and other non-public ranges */
const NON_PUBLIC_ADDRESSES = new BlockList()
for (const [network, prefix] of [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4]
] as const) {
	NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4')
}

for (const [network, prefix] of [
	['::', 128],
	['::1', 128],
	['64:ff9b::', 96],
	['100::', 64],
	['2001:db8::', 32],
	['2002::', 16],
	['fc00::', 7],
	['fe80::', 10],
	['ff00::', 8]
] as const) {
	NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6')
}

const isPublicAddress = (address: string) => {
	const family = isIP(address)
	if (!family) return false
	// BlockList matches IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) against the IPv4 rules
	return !NON_PUBLIC_ADDRESSES.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

/**
 * Throws unless `url` is http(s) and every address its host resolves to is public.
 * Link previews fetch URLs taken from message text and from the fetched page,
 * so without this a preview can reach services on the local network.
 * @returns the first resolved address
 */
export const assertPublicHttpUrl = async (url: string) => {
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		throw new Boom('Invalid link preview URL', { statusCode: 400 })
	}

	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new Boom('Link preview URL must use http or https', { statusCode: 400 })
	}

	const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
	const addresses = await dns.lookup(hostname, { all: true, verbatim: true })
	if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
		throw new Boom('Link preview URL does not resolve to a public address', { statusCode: 403 })
	}

	return addresses[0]!.address
}

/**
 * Fetches a URL for a link preview, checking every redirect hop with assertPublicHttpUrl.
 * DNS is resolved again when connecting, so this narrows but does not remove DNS rebinding.
 */
const fetchPublicHttpStream = async (url: string, fetchOpts: URLGenerationOptions['fetchOpts']) => {
	const { timeout, headers, dispatcher } = fetchOpts as URLGenerationOptions['fetchOpts'] & RequestInit
	let current = url
	for (let redirects = 0; ; redirects++) {
		await assertPublicHttpUrl(current)
		const response = await fetch(current, {
			dispatcher,
			method: 'GET',
			headers,
			redirect: 'manual',
			signal: timeout ? AbortSignal.timeout(timeout) : undefined
		})
		const location = response.headers.get('location')
		if (response.status >= 300 && response.status < 400 && location) {
			await response.body?.cancel()
			if (redirects >= MAX_PREVIEW_REDIRECTS) {
				throw new Boom('Too many redirects for link preview image', { statusCode: 400 })
			}

			current = new URL(location, current).toString()
			continue
		}

		if (!response.ok || !response.body) {
			throw new Boom(`Failed to fetch link preview image`, { statusCode: response.status || 500 })
		}

		return Readable.fromWeb(response.body as any)
	}
}

/** Fetches an image and generates a thumbnail for it */
const getCompressedJpegThumbnail = async (url: string, { thumbnailWidth, fetchOpts }: URLGenerationOptions) => {
	const stream = await fetchPublicHttpStream(url, fetchOpts)
	const result = await extractImageThumb(stream, thumbnailWidth)
	return result
}

export type URLGenerationOptions = {
	thumbnailWidth: number
	fetchOpts: {
		/** Timeout in ms */
		timeout: number
		proxyUrl?: string
		headers?: HeadersInit
	}
	uploadImage?: WAMediaUploadFunction
	logger?: ILogger
}

/**
 * Given a piece of text, checks for any URL present, generates link preview for the same and returns it
 * Return undefined if the fetch failed or no URL was found
 * @param text first matched URL in text
 * @returns the URL info required to generate link preview
 */
export const getUrlInfo = async (
	text: string,
	opts: URLGenerationOptions = {
		thumbnailWidth: THUMBNAIL_WIDTH_PX,
		fetchOpts: { timeout: 3000 }
	}
): Promise<WAUrlInfo | undefined> => {
	try {
		// retries
		let retries = 0
		const maxRetry = 5

		const { getLinkPreview } = await import('link-preview-js')
		let previewLink = text
		if (!text.startsWith('https://') && !text.startsWith('http://')) {
			previewLink = 'https://' + previewLink
		}

		const info = await getLinkPreview(previewLink, {
			...opts.fetchOpts,
			// 'manual' so every redirect goes through handleRedirects and resolveDNSHost.
			// With 'follow', fetch follows redirects itself and neither check runs.
			followRedirects: 'manual',
			handleRedirects: (baseURL: string, forwardedURL: string) => {
				const urlObj = new URL(baseURL)
				const forwardedURLObj = new URL(forwardedURL)
				if (retries >= maxRetry) {
					return false
				}

				if (
					forwardedURLObj.hostname === urlObj.hostname ||
					forwardedURLObj.hostname === 'www.' + urlObj.hostname ||
					'www.' + forwardedURLObj.hostname === urlObj.hostname
				) {
					retries += 1
					return true
				} else {
					return false
				}
			},
			resolveDNSHost: assertPublicHttpUrl,
			headers: opts.fetchOpts?.headers as {}
		})
		if (info && 'title' in info && info.title) {
			const [image] = info.images

			const urlInfo: WAUrlInfo = {
				'canonical-url': info.url,
				'matched-text': text,
				title: info.title,
				description: info.description,
				originalThumbnailUrl: image
			}

			if (opts.uploadImage) {
				// the image URL comes from the fetched page, so fetch it through the same guard
				const { imageMessage } = await prepareWAMessageMedia(
					{ image: { stream: await fetchPublicHttpStream(image!, opts.fetchOpts) } },
					{
						upload: opts.uploadImage,
						mediaTypeOverride: 'thumbnail-link',
						options: opts.fetchOpts
					}
				)
				urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail ? Buffer.from(imageMessage.jpegThumbnail) : undefined
				urlInfo.highQualityThumbnail = imageMessage || undefined
			} else {
				try {
					urlInfo.jpegThumbnail = image ? (await getCompressedJpegThumbnail(image, opts)).buffer : undefined
				} catch (error: any) {
					opts.logger?.debug({ err: error.stack, url: previewLink }, 'error in generating thumbnail')
				}
			}

			return urlInfo
		}
	} catch (error: any) {
		if (!error.message.includes('receive a valid')) {
			throw error
		}
	}
}
