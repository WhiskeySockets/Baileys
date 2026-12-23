import { Boom } from '@hapi/boom'
import { promises as dns } from 'dns'
import http from 'http'
import https, { type Agent } from 'https'
import { BlockList, isIP, type LookupFunction } from 'net'
import { Readable, Transform } from 'stream'
import zlib from 'zlib'
import type { WAMediaUploadFunction, WAUrlInfo } from '../Types'
import { toHeaderRecord } from './headers'
import {
	discardRawBody,
	getCustomGlobalDispatcher,
	httpFetch,
	isBoomRequestError,
	REDIRECT_STATUSES,
	sanitizedRequestFailure
} from './http-request'
import type { ILogger } from './logger'
import { prepareWAMessageMedia } from './messages'
import {
	extractImageThumb,
	isUsableUploadDirectPath,
	safeUploadLoggerFrom,
	uploadErrorLogFields
} from './messages-media'

const THUMBNAIL_WIDTH_PX = 192
const MAX_PREVIEW_REDIRECTS = 5
/** only the <head> matters for a preview; stop reading pages after this many bytes */
const MAX_PREVIEW_HTML_BYTES = 2 * 1024 * 1024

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
	// unspecified, loopback and IPv4-compatible (::a.b.c.d)
	['::', 96],
	// IPv4-translated (SIIT)
	['::ffff:0:0:0', 96],
	// NAT64, well-known and local-use prefixes
	['64:ff9b::', 96],
	['64:ff9b:1::', 48],
	['100::', 64],
	['2001:db8::', 32],
	['3fff::', 20],
	['2002::', 16],
	['fc00::', 7],
	['fe80::', 10],
	// deprecated site-local
	['fec0::', 10],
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

const nonPublicAddressError = () =>
	new Boom('Link preview URL does not resolve to a public address', { statusCode: 403 })

const resolvePublicAddresses = async (hostname: string) => {
	const addresses = await dns.lookup(hostname, { all: true, verbatim: true })
	if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
		throw nonPublicAddressError()
	}

	return addresses
}

/**
 * Checks that a link leads to a public address, so a link preview can't reach your local network.
 *
 * @param url - the link
 * @returns the first address of its server
 * @throws `Boom` 400 if it isn't an `http` or `https` link, or 403 if an address isn't public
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

	// userinfo would become a Basic authorization header on some
	// transports, be dropped on others, and be echoed in a native
	// fetch error; port 0 is likewise rewritten or refused by
	// transport, so neither is fetched at all
	if (parsed.username || parsed.password || parsed.port === '0') {
		throw new Boom('Invalid link preview URL', { statusCode: 400 })
	}

	// an empty label ('..', '.example.com', 'example..com') names no
	// host that can resolve; one trailing root dot is the same host
	const hostname = parsed.hostname.startsWith('[') ? parsed.hostname : parsed.hostname.replace(/\.$/, '')
	if (!hostname || hostname.split('.').some(label => !label)) {
		throw new Boom('Invalid link preview URL', { statusCode: 400 })
	}

	const addresses = await resolvePublicAddresses(parsed.hostname.replace(/^\[|\]$/g, ''))
	return addresses[0]!.address
}

/**
 * DNS lookup for preview connections. Checking the address here, when the socket
 * connects, means a host cannot pass the check and then resolve somewhere else.
 */
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
	resolvePublicAddresses(hostname).then(
		addresses => {
			if (options.all) {
				callback(null, addresses)
			} else {
				callback(null, addresses[0]!.address, addresses[0]!.family)
			}
		},
		error => callback(error, '', 0)
	)
}

type PreviewFetchOptions = URLGenerationOptions['fetchOpts']

// fetch options are read once into a snapshot: a mutating getter
// must not switch the transport or proxy between redirect hops, or
// answer a different timeout than the one that was checked
const snapshotPreviewFetchOptions = (given: PreviewFetchOptions): PreviewFetchOptions => {
	try {
		const timeout = given.timeout
		const proxyUrl = given.proxyUrl
		const maxContentLength = given.maxContentLength
		// checked here, where they are read once: a non-string proxyUrl
		// would be coerced by the concatenation that prefixes the link,
		// and a non-number limit by the comparison that enforces it,
		// either of which can throw raw or silently not limit at all
		if (
			(proxyUrl !== undefined && typeof proxyUrl !== 'string') ||
			(maxContentLength !== undefined &&
				(typeof maxContentLength !== 'number' || !Number.isFinite(maxContentLength) || maxContentLength < 0))
		) {
			throw new Error('invalid')
		}

		return {
			// a fractional or huge timeout throws raw out of
			// AbortSignal.timeout; only a usable one is kept
			timeout:
				typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0
					? Math.min(Math.floor(timeout), 2_147_483_647)
					: 3000,
			proxyUrl,
			dispatcher: given.dispatcher,
			agent: given.agent,
			maxContentLength,
			// validated and copied here: an invalid or hostile header
			// set must not throw raw at request time
			headers: given.headers === undefined ? undefined : toHeaderRecord(new Headers(given.headers))
		}
	} catch {
		throw new Boom('Invalid link preview options', { statusCode: 400 })
	}
}

/** Errors the stream once more than `maxBytes` have passed through */
const limitBytes = (body: Readable, maxBytes: number | undefined): Readable => {
	// a cap of 0 refuses every byte; only an absent cap is unlimited
	if (maxBytes === undefined) {
		return body
	}

	let seen = 0
	const limited = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			seen += chunk.length
			if (seen > maxBytes) {
				callback(new Boom('Link preview image exceeds maxContentLength', { statusCode: 413 }))
			} else {
				callback(null, chunk)
			}
		}
	})
	body.on('error', err => limited.destroy(err))
	limited.on('close', () => body.destroy())
	return body.pipe(limited)
}

type PreviewResponse = {
	url: string
	status: number
	headers: Record<string, string>
	body: Readable
}

/**
 * Headers sent to an origin other than the one the preview was requested for.
 * Any other header (Authorization, Cookie, an API key) may be a credential
 * for the requested origin, so it is not sent elsewhere.
 */
const CROSS_ORIGIN_HEADERS = new Set([
	'accept',
	'accept-language',
	'accept-encoding',
	'user-agent',
	'cache-control',
	'pragma'
])

const headersForOrigin = (headers: Record<string, string>, credentialOrigin: string, url: URL) => {
	if (url.origin === credentialOrigin) {
		return headers
	}

	return Object.fromEntries(Object.entries(headers).filter(([name]) => CROSS_ORIGIN_HEADERS.has(name)))
}

const createDecoder = (coding: string) => {
	switch (coding) {
		case 'gzip':
		case 'x-gzip':
			return zlib.createGunzip()
		case 'deflate':
			return zlib.createInflate()
		case 'br':
			return zlib.createBrotliDecompress()
		default:
			// the coding is the server's text; it is not echoed
			throw new Boom('Unsupported content encoding for link preview', { statusCode: 415 })
	}
}

const SUPPORTED_CODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br'])

/**
 * node http does not decode response bodies, unlike fetch. Codings are listed in
 * the order they were applied, so they are undone from last to first.
 */
const decodeBody = (res: http.IncomingMessage): Readable => {
	const codings = (res.headers['content-encoding'] ?? '')
		.split(',')
		.map(coding => coding.trim().toLowerCase())
		.filter(coding => coding && coding !== 'identity')
		.reverse()

	// every coding is checked before any decoder is piped: a bogus
	// later coding must not leave an earlier decoder holding the body
	for (const coding of codings) {
		if (!SUPPORTED_CODINGS.has(coding)) {
			throw new Boom('Unsupported content encoding for link preview', { statusCode: 415 })
		}
	}

	let body: Readable = res
	for (const coding of codings) {
		const decoder = createDecoder(coding)
		const source = body
		source.on('error', err => decoder.destroy(err))
		decoder.on('close', () => source.destroy())
		body = source.pipe(decoder)
	}

	return body
}

/** One request with node http(s), with the address checked at connect time */
const requestDirect = (url: URL, headers: Record<string, string>, signal: AbortSignal | undefined) =>
	new Promise<PreviewResponse>((resolve, reject) => {
		const client = url.protocol === 'https:' ? https : http
		let responded = false
		const req = client.request(url, { method: 'GET', headers, lookup: publicOnlyLookup, agent: false, signal }, res => {
			responded = true
			let responseHeaders: Record<string, string>
			let status: number
			let body: Readable = res
			try {
				responseHeaders = {}
				for (const [key, value] of Object.entries(res.headers)) {
					if (typeof value !== 'undefined') {
						responseHeaders[key] = Array.isArray(value) ? value.join(', ') : value
					}
				}

				status = res.statusCode ?? 0
				// only a 2xx body is read; redirect and error bodies are discarded undecoded
				if (status >= 200 && status < 300) {
					body = decodeBody(res)
				}
			} catch (error) {
				discardRawBody(res)
				reject(error)
				return
			}

			resolve({ url: url.toString(), status, headers: responseHeaders, body })
		})
		req.on('error', error => {
			// a Boom here is this module's own (the connect-time address
			// check refusing a non-public host), and an aborted signal
			// reports its own reason, so a timeout still reads as one;
			// a transport failure is sanitized, as its message may echo
			// the host or a credential
			if (signal?.aborted) {
				reject(signal.reason)
			} else if (isBoomRequestError(error)) {
				reject(error)
			} else {
				reject(sanitizedRequestFailure(error, 'Link preview request failed'))
			}
		})
		// some responses (an upgrade, for one) close the request without a response or an error
		req.on('close', () => {
			if (!responded) {
				reject(new Boom('Link preview request closed without a response', { statusCode: 502 }))
			}
		})
		req.end()
	})

/**
 * One request through fetch. Used when the app routes requests through its own
 * agent, dispatcher or a proxyUrl: the proxy connects, so only the pre-check applies.
 */
const requestViaFetch = async (
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
	givenFetchOpts: PreviewFetchOptions
): Promise<PreviewResponse> => {
	const { agent, dispatcher, proxyUrl } = snapshotPreviewFetchOptions(givenFetchOpts)
	const response = await httpFetch(proxyUrl ? proxyUrl + url.toString() : url.toString(), {
		agent,
		dispatcher,
		method: 'GET',
		headers,
		redirect: 'manual',
		signal
	})
	return {
		url: url.toString(),
		status: response.status,
		headers: toHeaderRecord(response.headers),
		body: response.body ? Readable.fromWeb(response.body as any) : Readable.from([])
	}
}

/** Ends the wait for `promise` when `signal` aborts; a late result is ignored */
const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal | undefined) => {
	if (!signal) {
		return promise
	}

	signal.throwIfAborted()
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason)
		signal.addEventListener('abort', onAbort, { once: true })
		promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
	})
}

/** URL.parse, which Node 20.0 lacks */
const parseUrl = (url: string, base?: string) => {
	try {
		return new URL(url, base)
	} catch {
		return undefined
	}
}

/**
 * Resolves a redirect. With a prefix proxy, a Location that points back through
 * the proxy at a full URL is unwrapped to that URL. Any other Location is taken
 * as passed through from the target, so it resolves against the target.
 */
const resolveRedirect = (location: string, current: URL, proxyUrl: string | undefined) => {
	if (proxyUrl) {
		const viaProxy = parseUrl(location, proxyUrl + current.toString())?.toString()
		const target = viaProxy?.startsWith(proxyUrl) ? parseUrl(viaProxy.slice(proxyUrl.length)) : undefined
		if (target?.protocol === 'http:' || target?.protocol === 'https:') {
			return target
		}
	}

	try {
		return new URL(location, current)
	} catch {
		// the platform message echoes the Location, userinfo included
		throw new Boom('Invalid redirect location', { statusCode: 400 })
	}
}

/**
 * Fetches a URL for a link preview. Every hop, redirects included, must be
 * http(s) and resolve to public addresses only. Headers other than
 * CROSS_ORIGIN_HEADERS are only sent to `credentialOrigin`, which defaults to
 * the origin of `url`.
 */
const fetchPreviewResource = async (
	url: string,
	givenFetchOpts: PreviewFetchOptions,
	credentialOrigin?: string
): Promise<PreviewResponse> => {
	const fetchOpts = snapshotPreviewFetchOptions(givenFetchOpts)
	const headers = toHeaderRecord(fetchOpts.headers)
	const signal = AbortSignal.timeout(fetchOpts.timeout)
	let current = new URL(url)
	credentialOrigin ??= current.origin
	let leftCredentialOrigin = false
	for (let redirects = 0; ; redirects++) {
		// also covers IP literals, which skip the connect-time lookup
		await untilAborted(assertPublicHttpUrl(current.toString()), signal)
		// once the chain leaves the credential origin, returning to it
		// (A->B->A) does not restore the headers dropped on the way out
		leftCredentialOrigin ||= current.origin !== credentialOrigin
		const hopHeaders = leftCredentialOrigin
			? Object.fromEntries(Object.entries(headers).filter(([name]) => CROSS_ORIGIN_HEADERS.has(name)))
			: headersForOrigin(headers, credentialOrigin, current)
		const response =
			fetchOpts.agent || fetchOpts.dispatcher || fetchOpts.proxyUrl || getCustomGlobalDispatcher()
				? await requestViaFetch(current, hopHeaders, signal, fetchOpts)
				: await requestDirect(current, hopHeaders, signal)
		const location = response.headers['location']
		if (REDIRECT_STATUSES.has(response.status) && location) {
			discardRawBody(response.body)
			if (redirects >= MAX_PREVIEW_REDIRECTS) {
				throw new Boom('Too many redirects for link preview', { statusCode: 400 })
			}

			current = resolveRedirect(location, current, fetchOpts.proxyUrl)
			continue
		}

		if (response.status < 200 || response.status >= 300) {
			discardRawBody(response.body)
			// Boom only takes error statuses; anything else (a 304, say) is reported as a bad gateway
			throw new Boom('Failed to fetch link preview resource', {
				statusCode: response.status >= 400 ? response.status : 502,
				data: { status: response.status }
			})
		}

		return response
	}
}

const readPreviewHtml = async ({ body, headers }: PreviewResponse) => {
	const chunks: Buffer[] = []
	let length = 0
	for await (const chunk of body) {
		chunks.push(chunk)
		length += chunk.length
		if (length >= MAX_PREVIEW_HTML_BYTES) {
			// leaving the loop destroys the stream
			break
		}
	}

	const charset = /charset=\s*(?:"([^"]*)"|([^;\s]+))/i
		.exec(headers['content-type'] ?? '')
		?.slice(1)
		.find(Boolean)
		?.trim()
	let decoder: TextDecoder
	try {
		decoder = new TextDecoder(charset || 'utf-8')
	} catch {
		decoder = new TextDecoder('utf-8')
	}

	return decoder.decode(Buffer.concat(chunks).subarray(0, MAX_PREVIEW_HTML_BYTES))
}

/** Fetches an image and generates a thumbnail for it */
const getCompressedJpegThumbnail = async (url: string, givenOpts: URLGenerationOptions, credentialOrigin: string) => {
	let thumbnailWidth: number
	let givenFetchOpts: PreviewFetchOptions
	try {
		thumbnailWidth = givenOpts.thumbnailWidth
		givenFetchOpts = givenOpts.fetchOpts
	} catch {
		throw new Boom('Invalid link preview options', { statusCode: 400 })
	}

	const fetchOpts = snapshotPreviewFetchOptions(givenFetchOpts)

	const { body: unlimited } = await fetchPreviewResource(url, fetchOpts, credentialOrigin)
	const body = limitBytes(unlimited, fetchOpts.maxContentLength)
	const result = await extractImageThumb(body, thumbnailWidth)
	return result
}

/** How to make a link preview. */
export type URLGenerationOptions = {
	/** The width of the image, in pixels. */
	thumbnailWidth: number
	/** How to download the page and its image. */
	fetchOpts: {
		/** Timeout in ms. */
		timeout: number
		/** Put in front of the link, for proxies that work that way. */
		proxyUrl?: string
		/** An undici dispatcher, for example a `ProxyAgent`. The address is checked before each request, not when the dispatcher connects. */
		dispatcher?: RequestInit['dispatcher']
		/** Node http(s) Agent (for example an HttpsProxyAgent), checked the same way as `dispatcher`. */
		agent?: Agent
		/** Refuse thumbnail images larger than this many bytes. */
		maxContentLength?: number
		/** Headers for the requests. Another website gets only harmless ones. */
		headers?: HeadersInit
	}
	/** Uploads the image, so WhatsApp can show a large preview. Pass `sock.waUploadToServer`. */
	uploadImage?: WAMediaUploadFunction
	/**
	 * How long the thumbnail upload may wait, in milliseconds, with the same idle/total
	 * meaning as other media uploads. Defaults to the fetch timeout, so an optional
	 * thumbnail cannot hold the message far beyond its own budget.
	 */
	mediaUploadTimeoutMs?: number
	/** Gets errors. */
	logger?: ILogger
}

/**
 * Makes the preview of a link. Needs `link-preview-js`.
 *
 * @param text - the link
 * @param givenOpts - how to make it
 * @returns the preview, or `undefined` if the page has no title or couldn't be read
 */
export const getUrlInfo = async (
	text: string,
	givenOpts: URLGenerationOptions = {
		thumbnailWidth: THUMBNAIL_WIDTH_PX,
		fetchOpts: { timeout: 3000 }
	}
): Promise<WAUrlInfo | undefined> => {
	try {
		let opts: URLGenerationOptions
		let givenFetchOpts: PreviewFetchOptions
		try {
			// read once inside a guard: a throwing option getter is
			// an invalid option, never the getter's own error raw
			const mediaUploadTimeoutMs = givenOpts.mediaUploadTimeoutMs
			givenFetchOpts = givenOpts.fetchOpts
			opts = {
				thumbnailWidth: givenOpts.thumbnailWidth,
				fetchOpts: { timeout: 3000 },
				uploadImage: givenOpts.uploadImage,
				// an unreadable or unusable timeout defaults, as in
				// message generation, instead of reaching a transport;
				// a fractional one rounds up (0.5 is not the 0 that turns
				// the timeout off) and a huge one is capped, or the
				// built-in upload refuses it and the thumbnail is dropped
				mediaUploadTimeoutMs:
					typeof mediaUploadTimeoutMs === 'number' && Number.isFinite(mediaUploadTimeoutMs) && mediaUploadTimeoutMs >= 0
						? Math.min(Math.ceil(mediaUploadTimeoutMs), 2_147_483_647)
						: undefined,
				logger: safeUploadLoggerFrom(givenOpts)
			}
		} catch {
			throw new Boom('Invalid link preview options', { statusCode: 400 })
		}

		opts.fetchOpts = snapshotPreviewFetchOptions(givenFetchOpts)

		const { getPreviewFromContent } = await import('link-preview-js')
		let previewLink = text
		if (!text.startsWith('https://') && !text.startsWith('http://')) {
			previewLink = 'https://' + previewLink
		}

		if (!URL.canParse(previewLink)) {
			return undefined
		}

		// fetched here rather than by link-preview-js, so that every hop goes through the address check
		const response = await fetchPreviewResource(previewLink, opts.fetchOpts)
		const info = await getPreviewFromContent({
			url: response.url,
			status: response.status,
			headers: response.headers,
			data: await readPreviewHtml(response)
		})
		if (info && 'title' in info && info.title) {
			const [image] = info.images

			// a canonical link carrying userinfo or port 0 is retained
			// with the credential stripped and the port cleared; an
			// image link carrying either is not retained at all, and
			// an unparseable one is not retained either, since its
			// credential could not be stripped
			const retainedUrl = (value: string | undefined, drop: boolean): string | undefined => {
				if (!value) {
					return value
				}

				try {
					const parsed = new URL(value)
					if (parsed.username || parsed.password || parsed.port === '0') {
						if (drop) {
							return undefined
						}

						parsed.username = ''
						parsed.password = ''
						if (parsed.port === '0') {
							parsed.port = ''
						}

						return parsed.toString()
					}

					return value
				} catch {
					return drop ? undefined : previewLink
				}
			}

			const urlInfo: WAUrlInfo = {
				'canonical-url': retainedUrl(info.url, false)!,
				'matched-text': text,
				title: info.title,
				description: info.description,
				originalThumbnailUrl: retainedUrl(image, true)
			}

			// the image URL comes from the fetched page, so it goes through the same address check,
			// and gets the caller's headers only if it is on the origin the preview was requested for
			// (not the origin a redirect ended on). A failed image keeps the text preview.
			const pageOrigin = new URL(previewLink).origin
			try {
				if (image && opts.uploadImage) {
					const { body } = await fetchPreviewResource(image, opts.fetchOpts, pageOrigin)
					const { imageMessage } = await prepareWAMessageMedia(
						{ image: { stream: limitBytes(body, opts.fetchOpts.maxContentLength) } },
						{
							upload: opts.uploadImage,
							mediaTypeOverride: 'thumbnail-link',
							mediaUploadTimeoutMs: opts.mediaUploadTimeoutMs ?? opts.fetchOpts.timeout,
							logger: safeUploadLoggerFrom(opts),
							options: opts.fetchOpts
						}
					)
					urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail?.length
						? Buffer.from(imageMessage.jpegThumbnail)
						: undefined
					// WA Web (WAWebMediaLinkPreviewUtils / WAWebMediaDownloadMmsThumbnail) requires width and height to render HQ previews
					const thumbnailDirectPath = imageMessage?.directPath
					urlInfo.highQualityThumbnail =
						imageMessage?.width && imageMessage.height && isUsableUploadDirectPath(thumbnailDirectPath)
							? { ...imageMessage, directPath: thumbnailDirectPath }
							: undefined
				} else if (image) {
					urlInfo.jpegThumbnail = (await getCompressedJpegThumbnail(image, opts, pageOrigin)).buffer
				}
			} catch (error: any) {
				safeUploadLoggerFrom(opts)?.debug(uploadErrorLogFields(error), 'error in generating thumbnail')
			}

			return urlInfo
		}
	} catch (error: any) {
		let message: unknown
		try {
			message = error?.message
		} catch {}

		if (typeof message !== 'string' || !message.includes('receive a valid')) {
			throw error
		}
	}
}
