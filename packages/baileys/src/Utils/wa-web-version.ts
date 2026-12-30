import type { HttpRequestOptions } from '../Types'
import { httpFetch } from './http-request'

export const VERSION_FETCH_TIMEOUT_MS = 10_000

export async function requestWaWebVersion(
	options: HttpRequestOptions = {}
): Promise<{ response: Response; version?: [number, number, number] }> {
	const defaultHeaders = {
		'sec-fetch-site': 'none',
		'user-agent':
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
	}

	const headers = new Headers(defaultHeaders)
	new Headers(options.headers).forEach((value, key) => headers.set(key, value))

	const response = await httpFetch('https://web.whatsapp.com/sw.js', {
		...options,
		method: 'GET',
		headers,
		signal: options.signal ?? AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS)
	})

	if (!response.ok) {
		return { response }
	}

	const regex = /\\?"client_revision\\?":\s*(\d+)/
	const revision = (await response.text()).match(regex)?.[1]
	return { response, version: revision ? [2, 3000, +revision] : undefined }
}
