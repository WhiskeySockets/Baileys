import { Boom } from '@hapi/boom'
import type { IncomingMessage } from 'http'
import type { Agent } from 'https'
import { Readable } from 'stream'
import type { HttpRequestOptions } from '../Types'
import { headersForRedirect, toHeaderRecord } from './headers'

const MAX_REDIRECTS = 20
/** The RequestInit fields native fetch reads; `agent` and `dispatcher` are captured separately */
const NATIVE_FETCH_FIELDS = [
	'method',
	'headers',
	'body',
	'mode',
	'credentials',
	'cache',
	'redirect',
	'referrer',
	'referrerPolicy',
	'integrity',
	'keepalive',
	'signal',
	'window',
	'priority',
	'duplex'
] as const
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

export const isFetchDispatcher = (agent: unknown): boolean => {
	try {
		return typeof (agent as { dispatch?: unknown } | undefined)?.dispatch === 'function'
	} catch {
		return false
	}
}

const isBun = () => typeof process !== 'undefined' && process.versions?.bun !== undefined

/**
 * The dispatcher the app installed with undici's setGlobalDispatcher(), for example a ProxyAgent.
 * The plain Agent that Node installs on first fetch does not count.
 */
export const getCustomGlobalDispatcher = (): unknown => {
	const candidates: unknown[] = []
	try {
		candidates.push((globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')])
	} catch {}

	if (isBun()) {
		// Bun answers `import 'undici'` with its own module, which keeps the dispatcher to itself
		const { getBuiltinModule } = process as unknown as {
			getBuiltinModule?: (id: string) => { getGlobalDispatcher?: () => unknown } | undefined
		}
		try {
			candidates.push(getBuiltinModule?.('undici')?.getGlobalDispatcher?.())
		} catch {}
	}

	return candidates.find(dispatcher => {
		try {
			return dispatcher && !['Agent', 'Dispatcher'].includes(dispatcher.constructor?.name)
		} catch {
			return false
		}
	})
}

/** Throws for a dispatcher that would let requests skip the proxy it was created with */
// the validated request function is captured and bound: re-reading
// it after the assert lets a mutating getter throw raw, or swap in
// a different function than the one that was checked
const captureDispatcherRequest = (dispatcher: unknown): Dispatcher['request'] | undefined => {
	try {
		const dispatch = (dispatcher as { dispatch?: unknown } | undefined)?.dispatch
		const request = (dispatcher as Dispatcher | undefined)?.request
		return typeof dispatch === 'function' && typeof request === 'function' ? request.bind(dispatcher) : undefined
	} catch {
		return undefined
	}
}

export function assertUsableDispatcher(dispatcher: unknown): asserts dispatcher is Dispatcher {
	const usable = !!captureDispatcherRequest(dispatcher)

	if (!usable) {
		// Bun's `undici` accepts a proxy and drops it, so there is nothing left here to connect through
		throw new Boom(
			"Bun's built-in undici ignores dispatchers, so this request would skip your proxy. Pass a Node agent instead, such as HttpsProxyAgent or SocksProxyAgent, as `fetchAgent` or `options.agent`.",
			{ statusCode: 501 }
		)
	}
}

/** Same for `agent`: a ProxyAgent imported from 'undici' on Bun is neither a Node agent nor a working dispatcher */
export const assertUsableAgent = (agent: unknown) => {
	let addRequest: unknown
	try {
		addRequest = (agent as { addRequest?: unknown } | undefined)?.addRequest
	} catch {
		// a throwing getter is not a usable agent either; on Bun a
		// usable dispatcher behind it still works, anything else is
		// refused without the getter's own error
		if (isBun() && agent) {
			assertUsableDispatcher(agent)
			return
		}

		throw new Boom('Invalid agent', { statusCode: 400 })
	}

	if (isBun() && agent && typeof addRequest !== 'function') {
		assertUsableDispatcher(agent)
	}
}

const assertHttpRequestUrl = (url: URL) => {
	// userinfo would become a Basic authorization header (or be dropped
	// silently by a dispatcher), port 0 is rewritten to the default port
	// by node:http, and a non-http(s) scheme throws raw; refuse all three
	// without echoing the URL, which may carry the credential
	const hostname = url.hostname.startsWith('[') ? url.hostname : url.hostname.replace(/\.$/, '')
	if (
		(url.protocol !== 'http:' && url.protocol !== 'https:') ||
		url.username ||
		url.password ||
		url.port === '0' ||
		!hostname ||
		hostname.split('.').some(label => !label)
	) {
		throw new Boom('Invalid request URL', { statusCode: 400 })
	}
}

// every field is read in a guard: a transport error is untrusted, and a
// throwing getter on it must not replace the failure being reported
const readRequestErrorField = (error: unknown, field: string): unknown => {
	try {
		return error && (typeof error === 'object' || typeof error === 'function')
			? (error as Record<string, unknown>)[field]
			: undefined
	} catch {
		return undefined
	}
}

/**
 * Whether an error is a Boom, without `instanceof`: Boom's
 * Symbol.hasInstance reads the untrusted error's isBoom, which may
 * throw. The prototype 'typeof' marker Boom sets decides first, and a
 * Boom-shaped plain error still counts.
 *
 * @param error - the candidate error
 * @returns whether it is a Boom
 */
export const isBoomRequestError = (error: unknown): boolean =>
	readRequestErrorField(error, 'typeof') === Boom || readRequestErrorField(error, 'isBoom') === true

/**
 * A transport failure in a shape built here, not as the transport made
 * it: its message, data and stack may echo the URL or a credential.
 * Only a plain error code is kept, and an abort keeps its recognizable
 * name, so a caller branching on AbortError or TimeoutError still can.
 *
 * @param error - the transport's error
 * @param message - the failure message to report
 * @returns the sanitized failure
 */
const SANITIZED_REQUEST_FAILURE = Symbol('sanitizedRequestFailure')

/** Descriptions of the classification marks set on upload failures, here and in messages-media */
const CLASSIFICATION_MARKS = new Set([
	'sanitizedRequestFailure',
	'nonRetryableUploadError',
	'invalidUploadResponse',
	'classifiedUploadFailure',
	'sanitizedUploadReason',
	'uploadBodyShapeError'
])

/**
 * Whether a failure's 502 was invented by sanitization rather than
 * answered by a server, so classification above does not mistake it
 * for a status the host returned.
 *
 * @param error - the candidate error
 * @returns whether sanitization invented its status
 */
export const isSanitizedRequestFailure = (error: unknown): boolean => {
	try {
		return !!(error && (typeof error === 'object' || typeof error === 'function') && SANITIZED_REQUEST_FAILURE in error)
	} catch {
		return false
	}
}

export const sanitizedRequestFailure = (error: unknown, message = 'Request failed'): Boom => {
	const code = readRequestErrorField(error, 'code')
	const plainCode =
		(typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) ||
		(typeof code === 'number' && Number.isSafeInteger(code))
			? code
			: undefined
	// a Boom the transport reported keeps its status: classification
	// above this layer decides terminal versus failover from it, and
	// only its message and data are untrusted
	let status: number | undefined
	if (isBoomRequestError(error)) {
		const data = readRequestErrorField(error, 'data')
		const dataStatus = readRequestErrorField(data, 'status')
		const outputStatus = readRequestErrorField(readRequestErrorField(error, 'output'), 'statusCode')
		const candidate =
			typeof dataStatus === 'number' && Number.isInteger(dataStatus) && dataStatus >= 99 && dataStatus <= 999
				? dataStatus
				: outputStatus
		if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 99 && candidate <= 999) {
			status = candidate
		}
	}

	const failure = new Boom(message, {
		statusCode: status !== undefined && status >= 400 ? status : 502,
		data: {
			...(status !== undefined ? { status } : {}),
			...(plainCode !== undefined ? { code: plainCode } : {})
		}
	})
	if (plainCode !== undefined) {
		;(failure as Error & { code?: string | number }).code = plainCode
	}

	if (status === undefined) {
		Object.defineProperty(failure, SANITIZED_REQUEST_FAILURE, { value: true })
	}

	const name = readRequestErrorField(error, 'name')
	if (name === 'AbortError' || name === 'TimeoutError') {
		failure.name = name
	}

	// classification marks ride on symbol properties; dropping them
	// would let an outer leg re-decide a failure an inner leg already
	// classified as local and terminal. Only the known marks ride,
	// and only as the `true` they are set with: any other symbol a
	// transport put on its error may carry a credential, and the
	// sanitized failure must not carry it onward. The marks are
	// private to the module that sets them, so they are recognised
	// by description; a foreign symbol with the same description
	// still cannot pass that module's own identity check
	try {
		if (error && (typeof error === 'object' || typeof error === 'function')) {
			for (const symbol of Object.getOwnPropertySymbols(error)) {
				if (!symbol.description || !CLASSIFICATION_MARKS.has(symbol.description)) {
					continue
				}

				const descriptor = Object.getOwnPropertyDescriptor(error, symbol)
				if (descriptor && 'value' in descriptor && descriptor.value === true) {
					Object.defineProperty(failure, symbol, { value: true })
				}
			}
		}
	} catch {}

	return failure
}

/** One request through a Node http(s) Agent, which fetch does not accept */
export const requestWithAgent = async (url: URL, agent: Agent, givenRequest: RawRequest): Promise<IncomingMessage> => {
	assertHttpRequestUrl(url)
	assertUsableAgent(agent)
	let method: RawRequest['method']
	let headers: RawRequest['headers']
	let body: RawRequest['body']
	let signal: RawRequest['signal']
	try {
		method = givenRequest.method
		headers = givenRequest.headers
		body = givenRequest.body
		signal = givenRequest.signal
	} catch {
		throw new Boom('Invalid request', { statusCode: 400 })
	}

	// headers are snapshotted once, in a guard: a throwing or mutating
	// value getter must not escape raw, or validate one value and send
	// another when node:http re-reads the caller's object. Method and
	// header names/values are checked against node:http's own token
	// and character rules, whose errors echo the offending text
	let headerSnapshot: Record<string, string> | undefined
	try {
		if (headers && typeof headers === 'object') {
			const entries = Object.entries(headers)
			if (
				entries.every(
					([name, value]) =>
						/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) &&
						typeof value === 'string' &&
						/^[\t\x20-\x7e\x80-\xff]*$/.test(value)
				)
			) {
				headerSnapshot = Object.fromEntries(entries)
			}
		}
	} catch {
		headerSnapshot = undefined
	}

	if (
		typeof method !== 'string' ||
		!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method) ||
		!headerSnapshot ||
		(body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array) && !(body instanceof Readable)) ||
		// fetch refuses a body on GET or HEAD; the manual path must not
		// send one the caller believes was refused
		(body !== undefined && /^GET$/i.test(method)) ||
		(signal !== undefined && !(signal instanceof AbortSignal))
	) {
		if (body instanceof Readable) {
			discardRawBody(body)
		}

		throw new Boom('Invalid request', { statusCode: 400 })
	}

	headers = headerSnapshot

	const httpModule = url.protocol === 'https:' ? await import('https') : await import('http')
	return new Promise((resolve, reject) => {
		let settled = false
		let responseRef: IncomingMessage | undefined
		let request: ReturnType<typeof httpModule.request>
		try {
			request = httpModule.request(url, { method, headers, agent, signal }, response => {
				settled = true
				responseRef = response
				response.on('close', () => {
					if (!response.complete) {
						request.destroy()
					}
				})
				resolve(response)
			})
		} catch (error) {
			// construction inputs were validated above, so a synchronous
			// throw here is the agent/transport's own failure
			if (body instanceof Readable) {
				discardRawBody(body)
			}

			reject(sanitizedRequestFailure(error))
			return
		}

		try {
			request.on('error', err => {
				// sanitized on both paths: after the response, the raw
				// error would otherwise reach whoever reads its body
				if (!settled) {
					settled = true
					reject(sanitizedRequestFailure(err))
				} else if (responseRef && !responseRef.destroyed) {
					responseRef.destroy(sanitizedRequestFailure(err))
				}
			})
			request.on('close', () => {
				if (!settled) {
					settled = true
					reject(new Boom('Request closed without a response', { statusCode: 502 }))
				}
			})
			if (body instanceof Readable) {
				body.on('error', err => {
					try {
						request.destroy(err)
					} catch {}
				})
				request.on('close', () => discardRawBody(body))
				body.pipe(request)
			} else {
				request.end(body)
			}
		} catch {
			if (body instanceof Readable) {
				discardRawBody(body)
			}

			try {
				request.destroy()
			} catch {}

			if (!settled) {
				settled = true
				reject(new Boom('Invalid request', { statusCode: 400 }))
			}
		}
	})
}

/** One request through an undici dispatcher, without going through fetch */
export const requestWithDispatcher = async (
	url: URL,
	dispatcher: unknown,
	givenRequest: RawRequest & {
		headersTimeoutMs?: number
		bodyTimeoutMs?: number
		// the upload leg classifies and sanitizes the failure itself,
		// including the reason a terminal Boom carries; sanitizing here
		// first would drop that reason before classification
		preserveFailure?: boolean
	}
): Promise<RawResponse> => {
	assertHttpRequestUrl(url)
	const request = captureDispatcherRequest(dispatcher)
	if (!request) {
		assertUsableDispatcher(dispatcher)
		throw new Boom('Invalid dispatcher', { statusCode: 501 })
	}

	let method: RawRequest['method']
	let headers: RawRequest['headers']
	let body: RawRequest['body']
	let signal: RawRequest['signal']
	let headersTimeoutMs: number | undefined
	let bodyTimeoutMs: number | undefined
	let preserveFailure: boolean | undefined
	try {
		method = givenRequest.method
		headers = givenRequest.headers
		body = givenRequest.body
		signal = givenRequest.signal
		headersTimeoutMs = givenRequest.headersTimeoutMs
		bodyTimeoutMs = givenRequest.bodyTimeoutMs
		// read here, not in the catch below: a throwing getter there
		// would replace the transport failure being reported
		preserveFailure = givenRequest.preserveFailure
	} catch {
		throw new Boom('Invalid request', { statusCode: 400 })
	}

	if (body !== undefined && typeof method === 'string' && /^GET$/i.test(method)) {
		if (body instanceof Readable) {
			discardRawBody(body)
		}

		throw new Boom('Invalid request', { statusCode: 400 })
	}

	let response: Awaited<ReturnType<Dispatcher['request']>>
	try {
		response = await request({
			origin: url.origin,
			path: url.pathname + url.search,
			method,
			headers,
			body,
			signal,
			// undefined keeps the dispatcher's own default; upload passes its idle
			// limit explicitly, including 0 to turn it off
			headersTimeout: headersTimeoutMs,
			bodyTimeout: bodyTimeoutMs
		})
	} catch (error) {
		throw preserveFailure ? error : sanitizedRequestFailure(error)
	}

	// fields are read lazily and cached: a custom dispatcher whose
	// headers or body getter throws must not erase a terminal status
	// the caller could have classified without touching them, and a
	// mutating getter must not answer differently on a second read
	const cache: Partial<RawResponse> = {}
	const attempted = new Set<keyof RawResponse>()
	const lazy = <K extends keyof RawResponse>(field: K, read: () => RawResponse[K]) => ({
		enumerable: true,
		get: () => {
			// a throwing getter is read once too: the catch that
			// discards the body must not run it a second time
			if (!attempted.has(field)) {
				attempted.add(field)
				cache[field] = read()
			}

			return cache[field]
		}
	})

	return Object.defineProperties({} as RawResponse, {
		status: lazy('status', () => response.statusCode),
		headers: lazy('headers', () => response.headers),
		body: lazy('body', () => response.body)
	})
}

/** Best-effort discard of a body in any shape a transport may hand back: never drained, never throws */
export const discardRawBody = (body: unknown) => {
	const target = body as (Readable & { cancel?: unknown; destroyed?: unknown; closed?: unknown }) | null | undefined
	if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
		return
	}

	try {
		target.on?.('error', () => {})
	} catch {}

	const settleWithin = async (pending: Promise<unknown>): Promise<boolean> => {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				Promise.resolve(pending).then(
					() => true,
					() => false
				),
				new Promise<boolean>(resolve => {
					timer = setTimeout(() => resolve(false), 250)
					// discarding is best-effort background work; its timer
					// must not hold the process open on its own
					try {
						;(timer as unknown as { unref?: () => void }).unref?.()
					} catch {}
				})
			])
		} finally {
			if (timer) {
				clearTimeout(timer)
			}
		}
	}

	void (async () => {
		// destroy() that returns without closing (a no-op or hostile
		// body) must not stop the chain: only a closed body is done
		try {
			if (typeof target.destroy === 'function') {
				target.destroy()
				if (target.destroyed === true || target.closed === true) {
					return
				}
			}
		} catch {}

		try {
			const cancel = target.cancel
			if (typeof cancel === 'function' && (await settleWithin(cancel.call(target)))) {
				return
			}
		} catch {}

		try {
			const getReader = (target as unknown as ReadableStream).getReader
			if (typeof getReader === 'function') {
				const reader = getReader.call(target)
				try {
					if (await settleWithin(reader.cancel())) {
						return
					}
				} finally {
					try {
						reader.releaseLock()
					} catch {}
				}

				// the body was locked while the reader held it: retry
				// its own cancel now that the lock is released
				try {
					const cancel = target.cancel
					if (typeof cancel === 'function' && (await settleWithin(cancel.call(target)))) {
						return
					}
				} catch {}
			}
		} catch {}

		try {
			const iterator = target[Symbol.asyncIterator]?.()
			if (iterator && (await settleWithin(Promise.resolve(iterator.return?.())))) {
				return
			}
		} catch {}
	})().catch(() => {})
}

const toResponse = (
	status: number,
	headerEntries: [string, string | string[] | undefined][],
	body: Readable,
	url: URL
) => {
	try {
		const responseHeaders = new Headers()
		for (const [name, value] of headerEntries) {
			for (const item of Array.isArray(value) ? value : [value]) {
				if (item !== undefined) {
					responseHeaders.append(name, item)
				}
			}
		}

		if (NULL_BODY_STATUSES.has(status)) {
			discardRawBody(body)
		}

		const response = new Response(NULL_BODY_STATUSES.has(status) ? null : (Readable.toWeb(body) as ReadableStream), {
			status,
			headers: responseHeaders
		})
		Object.defineProperty(response, 'url', { value: url.toString() })
		return response
	} catch {
		discardRawBody(body)
		throw new Boom('Dispatcher returned an invalid response', { statusCode: 502 })
	}
}

/**
 * fetch() that also sends the request through `agent`, a Node http(s) Agent, on every runtime,
 * and through `dispatcher` on Bun, whose fetch ignores it without an error.
 */
export const httpFetch = async (input: string | URL, givenOptions: HttpRequestOptions = {}): Promise<Response> => {
	// fields are read once inside a guard, and only the ones the
	// manual path uses: spreading the caller's options would run
	// every getter it carries, used or not, raw
	let agent: HttpRequestOptions['agent']
	let givenDispatcher: HttpRequestOptions['dispatcher']
	try {
		agent = givenOptions.agent
		givenDispatcher = givenOptions.dispatcher
	} catch {
		throw new Boom('Invalid request options', { statusCode: 400 })
	}

	let inputString: string
	try {
		inputString = input.toString()
		if (typeof inputString !== 'string') {
			throw new Error('invalid')
		}
	} catch {
		throw new Boom('Invalid request URL', { statusCode: 400 })
	}

	// every transport refuses the same URLs: native fetch would echo
	// userinfo in its error on Node and send it as Basic auth on Bun,
	// so the check runs before the delegation, not only on the
	// manual paths
	let parsedInput: URL
	try {
		parsedInput = new URL(inputString)
	} catch {
		throw new Boom('Invalid request URL', { statusCode: 400 })
	}

	assertHttpRequestUrl(parsedInput)

	const nodeAgent = agent && !isFetchDispatcher(agent) ? agent : undefined
	const dispatcher = givenDispatcher ?? (nodeAgent ? undefined : agent)
	const bunDispatcher = !nodeAgent && isBun() ? (dispatcher ?? getCustomGlobalDispatcher()) : undefined
	if (!nodeAgent && !bunDispatcher) {
		// the init is built from the fields fetch reads, each once:
		// copying every own property would re-read the agent and
		// dispatcher getters after the transport was chosen from
		// their first answers, and run getters fetch never uses
		const init: Record<string, unknown> = {}
		try {
			for (const field of NATIVE_FETCH_FIELDS) {
				const value = (givenOptions as Record<string, unknown>)[field]
				if (value !== undefined) {
					init[field] = value
				}
			}
		} catch {
			throw new Boom('Invalid request options', { statusCode: 400 })
		}

		return fetch(inputString, { ...init, ...(dispatcher ? { dispatcher } : {}) })
	}

	let initHeaders: HttpRequestOptions['headers']
	let initMethod: HttpRequestOptions['method']
	let initBody: HttpRequestOptions['body']
	let initSignal: HttpRequestOptions['signal']
	let initRedirect: HttpRequestOptions['redirect']
	try {
		initHeaders = givenOptions.headers
		initMethod = givenOptions.method
		initBody = givenOptions.body
		initSignal = givenOptions.signal
		initRedirect = givenOptions.redirect
	} catch {
		throw new Boom('Invalid request options', { statusCode: 400 })
	}

	let current: URL
	let headers: Headers
	let method: string
	try {
		// the platform messages here echo the URL (userinfo included),
		// the header name or the method, so none of them is kept
		current = new URL(inputString)
		headers = new Headers(initHeaders)
		if (initMethod !== undefined && typeof initMethod !== 'string') {
			throw new Error('invalid')
		}

		method = initMethod?.toUpperCase() ?? 'GET'
		if (
			!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method) ||
			['CONNECT', 'TRACE', 'TRACK'].includes(method) ||
			(initSignal !== undefined && initSignal !== null && !(initSignal instanceof AbortSignal)) ||
			(initRedirect !== undefined && !['follow', 'manual', 'error'].includes(initRedirect))
		) {
			throw new Error('invalid')
		}

		if (
			initBody !== undefined &&
			initBody !== null &&
			typeof initBody !== 'string' &&
			!(initBody instanceof Uint8Array) &&
			!(initBody instanceof Readable)
		) {
			throw new Error('invalid')
		}
	} catch {
		throw new Boom('Invalid request', { statusCode: 400 })
	}

	let body = (initBody ?? undefined) as RawRequest['body']
	if (body !== undefined && method === 'GET') {
		if (body instanceof Readable) {
			discardRawBody(body)
		}

		throw new Boom('Invalid request', { statusCode: 400 })
	}

	for (let redirects = 0; ; redirects++) {
		assertHttpRequestUrl(current)
		const request: RawRequest = {
			method,
			headers: toHeaderRecord(headers),
			body,
			signal: initSignal ?? undefined
		}
		let response: RawResponse
		try {
			if (nodeAgent) {
				const message = await requestWithAgent(current, nodeAgent, request)
				// lazy like the dispatcher path: a custom agent's response
				// whose statusCode or headers getter throws is read inside
				// the guard below, not eagerly here where it would escape raw
				const cache: Partial<RawResponse> = {}
				const attempted = new Set<keyof RawResponse>()
				const lazy = <K extends keyof RawResponse>(field: K, read: () => RawResponse[K]) => ({
					enumerable: true,
					get: () => {
						if (!attempted.has(field)) {
							attempted.add(field)
							cache[field] = read()
						}

						return cache[field]
					}
				})
				response = Object.defineProperties({} as RawResponse, {
					status: lazy('status', () => message.statusCode ?? 0),
					headers: lazy('headers', () => message.headers),
					body: lazy('body', () => message)
				})
			} else {
				response = await requestWithDispatcher(current, bunDispatcher, request)
			}
		} catch (error) {
			// the legs report their own failures as Booms; anything
			// else escaping one is a transport failure, sanitized
			// like the legs sanitize theirs
			throw isBoomRequestError(error) ? error : sanitizedRequestFailure(error)
		}

		// the fields are read once, inside one guard: a status, headers
		// or body getter that throws is an invalid response reported as
		// a 502, never rethrown with whatever it carries, and the body
		// is discarded when it can be read at all
		let status: number
		let headerEntries: [string, string | string[] | undefined][]
		let responseBody: Readable
		let location: string | undefined
		try {
			status = response.status
			// entries are snapshotted here, in the guard: building the
			// Response from the headers object would re-read every
			// field getter a second time, outside it
			headerEntries = Object.entries(response.headers)
			responseBody = response.body
			const locationHeader = headerEntries.find(([name]) => name.toLowerCase() === 'location')?.[1]
			location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
		} catch {
			try {
				discardRawBody(response.body)
			} catch {}

			throw new Boom('Dispatcher returned an invalid response', { statusCode: 502 })
		}

		if (initRedirect === 'manual' || !REDIRECT_STATUSES.has(status) || !location) {
			return toResponse(status, headerEntries, responseBody, current)
		}

		// destroyed, not drained: an endless redirect body must not flow
		// unbounded in the background, and the origin is not echoed into
		// the error, where a credential-shaped host name would leak
		discardRawBody(responseBody)
		if (initRedirect === 'error') {
			throw new Boom('Unexpected redirect', { statusCode: 400 })
		}

		if (redirects >= MAX_REDIRECTS) {
			throw new Boom('Too many redirects', { statusCode: 400 })
		}

		let next: URL
		try {
			next = new URL(location, current)
		} catch {
			throw new Boom('Invalid redirect location', { statusCode: 400 })
		}

		// a 303 drops the body for every method, HEAD included: HEAD
		// stays HEAD, but its consumed stream is not replayed either
		const dropsBody = status === 303 || (method === 'POST' && [301, 302].includes(status))
		if (!dropsBody && body instanceof Readable) {
			// a stream body is consumed by the first leg; replaying it
			// would send an empty body, or hang against a kept
			// content-length, instead of the payload
			throw new Boom('Redirect requires replaying a stream body', { statusCode: 502 })
		}

		headers = headersForRedirect(headers, current, next)
		current = next

		if (dropsBody) {
			if (method !== 'HEAD') {
				method = 'GET'
			}

			body = undefined
			headers.delete('content-type')
			headers.delete('content-length')
		}
	}
}
