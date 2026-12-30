/** Any form of `HeadersInit` as a plain object with lower-case names, for APIs that don't take `Headers` */
export const toHeaderRecord = (headers: HeadersInit | undefined): Record<string, string> => {
	// The first `Headers` makes Node load all of undici, and every connection gets here, mostly without headers
	if (headers === undefined) return {}

	const entries: [string, string][] = []
	new Headers(headers).forEach((value, name) => entries.push([name, value]))
	return Object.fromEntries(entries)
}

/** Any other header (Authorization, Cookie, an API key) may be a credential */
const PUBLIC_HEADERS = new Set([
	'accept',
	'accept-language',
	'accept-encoding',
	'user-agent',
	'cache-control',
	'pragma'
])

/** The headers that can go to any website, also unencrypted */
export const withoutPrivateHeaders = (headers: HeadersInit | undefined) =>
	Object.fromEntries(Object.entries(toHeaderRecord(headers)).filter(([name]) => PUBLIC_HEADERS.has(name)))

const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization']

/** The headers for a request to `to` that `from` led to: credentials stay with the origin they were given for */
export const headersForRedirect = (headers: HeadersInit | undefined, from: string | URL, to: string | URL) => {
	const next = new Headers(headers)
	if (new URL(from).origin !== new URL(to).origin) {
		CREDENTIAL_HEADERS.forEach(name => next.delete(name))
	}

	return next
}
