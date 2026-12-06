import { Boom } from '@hapi/boom'
import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { BufferJSON, fetchLatestBaileysVersion, fetchLatestWaWebVersion, runDetached } from '../../Utils/generics'

describe('fetchLatestWaWebVersion', () => {
	const customHeaders: Record<string, HeadersInit> = {
		record: { 'User-Agent': 'custom-agent' },
		tuples: [['User-Agent', 'custom-agent']],
		Headers: new Headers({ 'User-Agent': 'custom-agent' })
	}

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it.each(Object.entries(customHeaders))('merges custom headers supplied as %s', async (_, headers) => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"client_revision":12345}'))

		await expect(fetchLatestWaWebVersion({ headers })).resolves.toEqual({
			version: [2, 3000, 12345],
			isLatest: true
		})

		const requestHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
		expect(requestHeaders.get('user-agent')).toBe('custom-agent')
		expect(requestHeaders.get('sec-fetch-site')).toBe('none')
	})
})

describe('BufferJSON', () => {
	const originalObject = {
		id: 1,
		key: Buffer.from([1, 2, 3, 4, 5]),
		nested: {
			data: Buffer.from([6, 7, 8])
		}
	}

	const legacyJsonString = '{"id":1,"key":{"0":1,"1":2,"2":3,"3":4,"4":5},"nested":{"data":{"0":6,"1":7,"2":8}}}'

	it('should correctly perform a round trip (stringify with replacer, parse with reviver)', () => {
		const serialized = JSON.stringify(originalObject, BufferJSON.replacer)

		expect(serialized).toContain('"type":"Buffer"')
		expect(serialized).not.toContain('"data":[1,2,3,4,5]')

		const revived = JSON.parse(serialized, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.key)).toBe(true)
		expect(Buffer.isBuffer(revived.nested.data)).toBe(true)
		expect(revived.key).toEqual(originalObject.key)
		expect(revived).toEqual(originalObject)
	})

	it('should correctly revive a legacy JSON string with object-like buffers', () => {
		const revived = JSON.parse(legacyJsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.key)).toBe(true)
		expect(Buffer.isBuffer(revived.nested.data)).toBe(true)
		expect(revived.key).toEqual(originalObject.key)
		expect(revived.nested.data).toEqual(originalObject.nested.data)
		expect(revived.id).toEqual(originalObject.id)
	})

	it('should not corrupt legitimate objects that are not buffers', () => {
		const legitimateProtoObject = {
			'0': 'some-value',
			'1': 'another-value'
		}
		const jsonString = JSON.stringify(legitimateProtoObject)
		const revived = JSON.parse(jsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived)).toBe(false)
		expect(revived).toEqual(legitimateProtoObject)
	})

	it('should not convert other objects or null values', () => {
		const otherObject = {
			a: 1,
			b: 2,
			c: null,
			d: { '0': 1, foo: 'bar' }
		}
		const jsonString = JSON.stringify(otherObject)
		const revived = JSON.parse(jsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.a)).toBe(false)
		expect(revived.c).toBeNull()
		expect(Buffer.isBuffer(revived.d)).toBe(false)
		expect(revived).toEqual(otherObject)
	})

	it('should correctly handle an empty object', () => {
		const revived = JSON.parse('{}', BufferJSON.reviver)
		expect(revived).toEqual({})
	})
})

describe('runDetached', () => {
	const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

	it('schedules work on a microtask so the caller tick is not blocked', async () => {
		// Pre-fix `runDetached` called `work()` inline, so even an `async`
		// work function ran its synchronous prologue in the caller's tick.
		// Post-fix it goes through `Promise.resolve().then(work)`, which
		// defers ALL of `work` (including the sync prologue) to a
		// microtask. The marker below records observation order: the
		// caller's "after runDetached" line must observe its own
		// synchronous statement BEFORE work's prologue runs.
		const order: string[] = []
		const logger = { error: () => {} }

		runDetached(async () => {
			order.push('work-prologue')
			await delay(0)
			order.push('work-after-await')
		}, logger)

		// Synchronous: runs immediately after `runDetached` returns. Must
		// land in `order` BEFORE the work's prologue (which is now
		// microtask-scheduled).
		order.push('caller-sync')

		await delay(20)

		expect(order[0]).toBe('caller-sync')
		expect(order).toContain('work-prologue')
		expect(order).toContain('work-after-await')
	})

	it('logs the actual rejection even when context carries a colliding `err` key', async () => {
		// Stage 9 round 2 fix: the logger payload spreads `context` BEFORE
		// `err` so a caller-supplied `context.err` (e.g. a previous failure
		// they're carrying through) can't shadow the actual exception that
		// just fired. Pre-fix the order was `{ err, ...context }` which
		// would let `context.err` overwrite the real one in the log.
		const errorCalls: Array<{ obj: unknown; msg?: string }> = []
		const logger = { error: (obj: unknown, msg?: string) => errorCalls.push({ obj, msg }) }

		runDetached(
			async () => {
				throw new Error('actual-detached-failure')
			},
			logger,
			{ op: 'unit-test', err: 'caller-supplied-misleading-value' }
		)

		// Detached rejection lands on a microtask later.
		await delay(10)

		expect(errorCalls).toHaveLength(1)
		const payload = errorCalls[0]!.obj as { op: string; err: unknown }
		expect(payload.op).toBe('unit-test')
		// The REAL Error must win — not the caller's misleading string.
		expect(payload.err).toBeInstanceOf(Error)
		expect((payload.err as Error).message).toBe('actual-detached-failure')
	})
})

describe('fetchLatestBaileysVersion', () => {
	const expectedUrl =
		'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/packages/baileys/src/Defaults/baileys-version.json'
	const bundledVersionJson = readFileSync(
		fileURLToPath(new URL('../../Defaults/baileys-version.json', import.meta.url)),
		'utf-8'
	)
	const jsonVersion = (JSON.parse(bundledVersionJson) as { version: [number, number, number] }).version

	// Fallback returns `baileysVersion` from `Utils/generics.ts`, which is updated weekly by update-version.yml,
	// whereas `baileys-version.json` is also updated daily by update-proto.yml. Read the fallback independently.
	const genericsSource = readFileSync(fileURLToPath(new URL('../../Utils/generics.ts', import.meta.url)), 'utf-8')
	const fallbackMatch = genericsSource.match(/const baileysVersion = \[(\d+),\s*(\d+),\s*(\d+)\]/)
	if (!fallbackMatch) {
		throw new Error('Could not find baileysVersion in Utils/generics.ts')
	}

	const bundledFallbackVersion = [Number(fallbackMatch[1]), Number(fallbackMatch[2]), Number(fallbackMatch[3])]

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('fetches and parses the monorepo baileys-version.json payload', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(bundledVersionJson, {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		)

		const result = await fetchLatestBaileysVersion()

		expect(fetchSpy).toHaveBeenCalledWith(expectedUrl, { method: 'GET' })
		expect(result).toEqual({
			version: jsonVersion,
			isLatest: true
		})
	})

	it('parses pretty-printed JSON written by update-proto.yml', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('{\n\t"version": [2, 3000, 1056491763]\n}\n', { status: 200 }))

		const result = await fetchLatestBaileysVersion()

		expect(result).toEqual({
			version: [2, 3000, 1056491763],
			isLatest: true
		})
	})

	it('forwards request options including dispatcher while enforcing GET and stripping body', async () => {
		const controller = new AbortController()
		const headers = { 'x-test': '1' }
		const dispatcher = { mockDispatcher: true }
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(JSON.stringify({ version: [2, 3000, 9999999999] }), { status: 200 }))

		const result = await fetchLatestBaileysVersion({
			method: 'POST',
			body: 'ignored',
			headers,
			dispatcher,
			signal: controller.signal
		})

		expect(fetchSpy).toHaveBeenCalledWith(expectedUrl, {
			method: 'GET',
			headers,
			dispatcher,
			signal: controller.signal
		})
		expect(result).toEqual({
			version: [2, 3000, 9999999999],
			isLatest: true
		})
	})

	it('falls back to the bundled version with Boom statusCode on HTTP error', async () => {
		jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('Not Found', { status: 404, statusText: 'Not Found' }))

		const result = await fetchLatestBaileysVersion()

		expect(result.isLatest).toBe(false)
		expect(result.version).toEqual(bundledFallbackVersion)
		expect(result.error).toBeInstanceOf(Boom)
		expect((result.error as Boom).output.statusCode).toBe(404)
	})

	it.each([
		['missing version key', JSON.stringify({})],
		['null payload', 'null'],
		['top-level array', JSON.stringify([2, 3000, 100])],
		['wrong tuple length', JSON.stringify({ version: [2, 3000] })],
		['extra tuple element', JSON.stringify({ version: [2, 3000, 100, 0] })],
		['non-numeric elements', JSON.stringify({ version: ['2', '3000', '100'] })],
		['non-integer element', JSON.stringify({ version: [2, 3000, 1.5] })],
		['unsafe integer', JSON.stringify({ version: [2, 3000, 1e20] })],
		['negative element', JSON.stringify({ version: [2, -1, 100] })]
	])('falls back to the bundled version on invalid payload (%s)', async (_label, body) => {
		jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }))

		const result = await fetchLatestBaileysVersion()

		expect(result.isLatest).toBe(false)
		expect(result.version).toEqual(bundledFallbackVersion)
		expect(result.error).toBeInstanceOf(Error)
		expect((result.error as Error).message).toContain('Could not parse version')
	})

	it('falls back to the bundled version on invalid JSON response', async () => {
		jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not-json', { status: 200 }))

		const result = await fetchLatestBaileysVersion()

		expect(result.isLatest).toBe(false)
		expect(result.version).toEqual(bundledFallbackVersion)
		expect((result.error as { name?: string } | undefined)?.name).toBe('SyntaxError')
	})

	it('falls back to the bundled version on network failure', async () => {
		const networkError = new TypeError('fetch failed')
		jest.spyOn(globalThis, 'fetch').mockRejectedValue(networkError)

		const result = await fetchLatestBaileysVersion()

		expect(result).toEqual({
			version: bundledFallbackVersion,
			isLatest: false,
			error: networkError
		})
	})
})
