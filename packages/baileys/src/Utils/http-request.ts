import { Boom } from '@hapi/boom'
import type { IncomingMessage } from 'http'
import type { Agent } from 'https'
import { Readable } from 'stream'
import type { HttpRequestOptions } from '../Types'
import { headersForRedirect, toHeaderRecord } from './headers'

const MAX_REDIRECTS = 20
/** fetch's redirect statuses; a 304 with a Location is not a redirect */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304])

/** The part of an undici Dispatcher used here */
type Dispatcher = {
	request(options: {
		origin: string
		path: string
		method: string
		headers: Record<string, string>
		body?: string | Uint8Array | Readable
		signal?: AbortSignal
		headersTimeout?: number
		bodyTimeout?: number
	}): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Readable }>
}

export type RawRequest = {
	method: string
	headers: Record<string, string>
	body?: string | Uint8Array | Readable
	signal?: AbortSignal
}

export type RawResponse = {
	status: number
	headers: Record<string, string | string[] | undefined>
	body: Readable
}

export const isFetchDispatcher = (agent: unknown): boolean =>
	typeof (agent as { dispatch?: unknown } | undefined)?.dispatch === 'function'

const isBun = () => typeof process !== 'undefined' && process.versions?.bun !== undefined

/**
 * The dispatcher the app installed with undici's setGlobalDispatcher(), for example a ProxyAgent.
 * The plain Agent that Node installs on first fetch does not count.
 */
export const getCustomGlobalDispatcher = (): unknown => {
	const candidates = [(globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')]]
	if (isBun()) {
		// Bun answers `import 'undici'` with its own module, which keeps the dispatcher to itself
		const { getBuiltinModule } = process as unknown as {
			getBuiltinModule?: (id: string) => { getGlobalDispatcher?: () => unknown } | undefined
		}
		candidates.push(getBuiltinModule?.('undici')?.getGlobalDispatcher?.())
	}

	return candidates.find(dispatcher => dispatcher && !['Agent', 'Dispatcher'].includes(dispatcher.constructor?.name))
}

/** Throws for a dispatcher that would let requests skip the proxy it was created with */
export function assertUsableDispatcher(dispatcher: unknown): asserts dispatcher is Dispatcher {
	if (!isFetchDispatcher(dispatcher) || typeof (dispatcher as Dispatcher).request !== 'function') {
		// Bun's `undici` accepts a proxy and drops it, so there is nothing left here to connect through
		throw new Boom(
			"Bun's built-in undici ignores dispatchers, so this request would skip your proxy. Pass a Node agent instead, such as HttpsProxyAgent or SocksProxyAgent, as `fetchAgent` or `options.agent`.",
			{ statusCode: 501 }
		)
	}
}

/** Same for `agent`: a ProxyAgent imported from 'undici' on Bun is neither a Node agent nor a working dispatcher */
export const assertUsableAgent = (agent: unknown) => {
	if (isBun() && agent && typeof (agent as { addRequest?: unknown }).addRequest !== 'function') {
		assertUsableDispatcher(agent)
	}
}

/** One request through a Node http(s) Agent, which fetch does not accept */
export const requestWithAgent = async (
	url: URL,
	agent: Agent,
	{ method, headers, body, signal }: RawRequest
): Promise<IncomingMessage> => {
	assertUsableAgent(agent)
	const httpModule = url.protocol === 'https:' ? await import('https') : await import('http')
	return new Promise((resolve, reject) => {
		let settled = false
		let responseRef: IncomingMessage | undefined
		const request = httpModule.request(url, { method, headers, agent, signal }, response => {
			settled = true
			responseRef = response
			response.on('close', () => {
				if (!response.complete) {
					request.destroy()
				}
			})
			resolve(response)
		})

		request.on('error', err => {
			if (!settled) {
				settled = true
				reject(err)
			} else if (responseRef && !responseRef.destroyed) {
				responseRef.destroy(err)
			}
		})
		request.on('close', () => {
			if (!settled) {
				settled = true
				reject(new Boom('Request closed without a response', { statusCode: 502 }))
			}
		})
		if (body instanceof Readable) {
			body.on('error', err => request.destroy(err))
			request.on('close', () => body.destroy())
			body.pipe(request)
		} else {
			request.end(body)
		}
	})
}

/** One request through an undici dispatcher, without going through fetch */
export const requestWithDispatcher = async (
	url: URL,
	dispatcher: unknown,
	{ method, headers, body, signal, idleTimeoutMs }: RawRequest & { idleTimeoutMs?: number }
): Promise<RawResponse> => {
	assertUsableDispatcher(dispatcher)
	const response = await dispatcher.request({
		origin: url.origin,
		path: url.pathname + url.search,
		method,
		headers,
		body,
		signal,
		headersTimeout: idleTimeoutMs,
		bodyTimeout: idleTimeoutMs
	})
	return { status: response.statusCode, headers: response.headers, body: response.body }
}

/** Reads what nobody needs, so that the connection can be used again. */
const discard = (body: Readable) => {
	// if the answer breaks off, some dispatchers report it here, and without a listener that ends the process
	body.on('error', () => {})
	body.resume()
}

const toResponse = ({ status, headers, body }: RawResponse, url: URL) => {
	const responseHeaders = new Headers()
	for (const [name, value] of Object.entries(headers)) {
		for (const item of Array.isArray(value) ? value : [value]) {
			if (item !== undefined) {
				responseHeaders.append(name, item)
			}
		}
	}

	if (NULL_BODY_STATUSES.has(status)) {
		discard(body)
	}

	const response = new Response(NULL_BODY_STATUSES.has(status) ? null : (Readable.toWeb(body) as ReadableStream), {
		status,
		headers: responseHeaders
	})
	Object.defineProperty(response, 'url', { value: url.toString() })
	return response
}

/**
 * fetch() that also sends the request through `agent`, a Node http(s) Agent, on every runtime,
 * and through `dispatcher` on Bun, whose fetch ignores it without an error.
 */
export const httpFetch = async (
	input: string | URL,
	{ agent, dispatcher: givenDispatcher, ...init }: HttpRequestOptions = {}
): Promise<Response> => {
	const nodeAgent = agent && !isFetchDispatcher(agent) ? agent : undefined
	const dispatcher = givenDispatcher ?? (nodeAgent ? undefined : agent)
	const bunDispatcher = !nodeAgent && isBun() ? (dispatcher ?? getCustomGlobalDispatcher()) : undefined
	if (!nodeAgent && !bunDispatcher) {
		return fetch(input.toString(), { ...init, ...(dispatcher ? { dispatcher } : {}) })
	}

	let current = new URL(input.toString())
	const { origin } = current
	let headers = new Headers(init.headers)
	let method = init.method?.toUpperCase() ?? 'GET'
	let body = (init.body ?? undefined) as RawRequest['body']
	for (let redirects = 0; ; redirects++) {
		const request: RawRequest = {
			method,
			headers: toHeaderRecord(headers),
			body,
			signal: init.signal ?? undefined
		}
		let response: RawResponse
		if (nodeAgent) {
			const message = await requestWithAgent(current, nodeAgent, request)
			response = { status: message.statusCode ?? 0, headers: message.headers, body: message }
		} else {
			response = await requestWithDispatcher(current, bunDispatcher, request)
		}

		const locationHeader = response.headers.location
		const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
		if (init.redirect === 'manual' || !REDIRECT_STATUSES.has(response.status) || !location) {
			return toResponse(response, current)
		}

		discard(response.body)
		if (init.redirect === 'error') {
			throw new Boom(`Unexpected redirect from ${origin}`, { statusCode: 400 })
		}

		if (redirects >= MAX_REDIRECTS) {
			throw new Boom(`Too many redirects fetching ${origin}`, { statusCode: 400 })
		}

		const next = new URL(location, current)
		headers = headersForRedirect(headers, current, next)
		current = next

		const becomesGet = response.status === 303 || (method === 'POST' && [301, 302].includes(response.status))
		if (becomesGet && method !== 'HEAD') {
			method = 'GET'
			body = undefined
			headers.delete('content-type')
			headers.delete('content-length')
		}
	}
}
