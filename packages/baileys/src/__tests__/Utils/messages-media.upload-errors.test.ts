import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import * as fs from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import type { MediaConnInfo, SocketConfig } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import {
	downloadContentFromMessage,
	downloadEncryptedContent,
	encryptedStream,
	getHttpStream,
	getRawMediaUploadData,
	getStream,
	getUrlFromDirectPath,
	getWAUploadToServer,
	hkdfInfoKey,
	isUsableUploadDirectPath,
	isUsableUploadUrl,
	isWhatsAppMediaHost,
	safeUploadLogger,
	uploadErrorLogFields,
	uploadErrorName,
	uploadWithNodeHttp
} from '../../Utils/messages-media'
import { uploadThroughFetch } from '../TestUtils/runtime'

const createLogger = (warns: string[] = [], warnObjects: unknown[] = []): ILogger => {
	const logger: ILogger = {
		level: 'silent',
		child: () => logger,
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: (...args: unknown[]) => {
			warns.push(String(args[args.length - 1]))
			warnObjects.push(args[0])
		},
		error: () => {}
	}
	return logger
}

const conn = (auth: string, ...hostnames: string[]): MediaConnInfo => ({
	auth,
	ttl: 60,
	hosts: hostnames.map(hostname => ({ hostname, maxContentLengthBytes: 1024 })),
	fetchDate: new Date()
})

const ok = (extra: Record<string, unknown> = {}) =>
	Response.json({ url: 'https://example.com/media', direct_path: '/media', ...extra })

describe('media upload error handling', () => {
	uploadThroughFetch()

	let tempFilePath: string
	let originalFetch: typeof globalThis.fetch
	let requestedUrls: string[]

	beforeAll(async () => {
		tempFilePath = path.join(os.tmpdir(), `test-upload-errors-${Date.now()}.txt`)
		await fs.promises.writeFile(tempFilePath, 'upload content')
	})

	afterAll(async () => {
		await fs.promises.unlink(tempFilePath).catch(() => {})
	})

	beforeEach(() => {
		originalFetch = globalThis.fetch
		requestedUrls = []
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
		jest.useRealTimers()
	})

	let lastWarns: string[] = []
	let consumedWarns = 0
	let partialBackoff = false
	const makeUpload = (
		refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>,
		customUploadHosts: SocketConfig['customUploadHosts'] = [],
		warns: string[] = [],
		extra: Partial<SocketConfig> = {},
		warnObjects: unknown[] = []
	) => {
		lastWarns = warns
		consumedWarns = 0
		partialBackoff = false
		return getWAUploadToServer(
			{
				customUploadHosts,
				logger: createLogger(warns, warnObjects),
				options: {},
				...extra
			} as Partial<SocketConfig> as SocketConfig,
			refreshMediaConn
		)
	}

	const serve = (handler: (url: string, call: number, init?: RequestInit) => Response | Promise<Response>) => {
		globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const url = String(input)
			requestedUrls.push(url)
			return handler(url, requestedUrls.length, init)
		}
	}

	const upload = (refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>) =>
		makeUpload(refreshMediaConn)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

	// The upload stats the file before each attempt, which is real I/O even under fake
	// timers. Guessing a number of flushes races that I/O under load, so wait until
	// the backoff timer is actually scheduled before moving the fake clock.
	const waitForBackoffTimer = async () => {
		for (let i = 0; i < 10_000; i++) {
			// a retry warns after the error body is read and before the backoff is
			// scheduled, so warn + pending timer means the timer is the backoff,
			// not an error-body deadline that would eat the advance budget
			const timerPending = typeof jest.getTimerCount !== 'function' || jest.getTimerCount() > 0
			if (timerPending && (partialBackoff || lastWarns.length > consumedWarns)) {
				consumedWarns = lastWarns.length
				return
			}

			await new Promise(resolve => setImmediate(resolve))
		}

		throw new Error('backoff timer was never scheduled')
	}

	const advanceUploadTimers = async (ms: number) => {
		let remaining = ms
		partialBackoff = ms % 1000 !== 0
		await waitForBackoffTimer()
		while (remaining > 0) {
			const step = Math.min(remaining, 1000)
			const requestsBefore = requestedUrls.length
			// Bun's jest has no async advance; the wait below covers the I/O it releases
			if (typeof jest.advanceTimersByTimeAsync === 'function') {
				await jest.advanceTimersByTimeAsync(step)
			} else {
				jest.advanceTimersByTime(step)
			}

			remaining -= step
			// the attempt the timer released runs on microtasks now that the file is
			// statted once up front; give it event-loop turns to ask its host, which
			// a partial advance (999 of 1000ms) correctly never does
			for (let i = 0; i < 500 && requestedUrls.length === requestsBefore; i++) {
				await new Promise(resolve => setImmediate(resolve))
			}

			if (remaining > 0) {
				partialBackoff = true
				await waitForBackoffTimer()
			}
		}
	}

	it.each([413, 415, 507])('stops at once on %s instead of trying every host', async status => {
		serve(() => new Response(JSON.stringify({ error: 'no' }), { status }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error instanceof Boom).toBe(true)
		expect(error.output.statusCode).toBe(status)
		expect(requestedUrls).toHaveLength(1)
	})

	it('stops on a redirect without a location, keeping its status', async () => {
		serve(() => new Response(null, { status: 302 }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error instanceof Boom).toBe(true)
		expect(error.message).toBe('Media upload failed with status 302')
		expect(error.data).toEqual({ status: 302, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it('waits 1, then 2, then 4 seconds between attempts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call < 4 ? new Response('{}', { status: 500 }) : ok()))

		const result = upload(async () =>
			conn('auth', 'one.example.com', 'two.example.com', 'three.example.com', 'four.example.com')
		)
		await advanceUploadTimers(0)
		expect(requestedUrls).toHaveLength(1)

		await advanceUploadTimers(999)
		expect(requestedUrls).toHaveLength(1)
		await advanceUploadTimers(1)
		expect(requestedUrls).toHaveLength(2)

		await advanceUploadTimers(1999)
		expect(requestedUrls).toHaveLength(2)
		await advanceUploadTimers(1)
		expect(requestedUrls).toHaveLength(3)

		await advanceUploadTimers(3999)
		expect(requestedUrls).toHaveLength(3)
		await advanceUploadTimers(1)
		expect(requestedUrls).toHaveLength(4)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'two.example.com',
			'three.example.com',
			'four.example.com'
		])
	})

	it('tries the next host after a network error', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => {
			if (call === 1) {
				throw new Error('socket hang up')
			}

			return ok()
		})

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('carries the last status when every host fails', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => new Response('{}', { status: call === 1 ? 500 : 503 }))

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(503)
		expect(requestedUrls).toHaveLength(2)
	})

	it('refreshes the media connection once on 401 and retries the same host with the new auth', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 401 }) : ok()))

		const result = upload(async force => {
			refreshes.push(force)
			return force
				? conn('fresh-auth', 'one.example.com', 'two.example.com')
				: conn('stale-auth', 'one.example.com', 'two.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls).toHaveLength(2)
		expect(new URL(requestedUrls[0]!).hostname).toBe('one.example.com')
		expect(new URL(requestedUrls[1]!).hostname).toBe('one.example.com')
		expect(requestedUrls[0]).toContain('auth=stale-auth')
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('does not refresh again on a second 401, but still tries the hosts left', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let forcedRefreshes = 0
		serve(() => new Response('{}', { status: 401 }))

		const result = upload(async force => {
			if (force) {
				forcedRefreshes++
			}

			return conn('auth', 'one.example.com', 'two.example.com')
		}).catch(e => e)
		await advanceUploadTimers(3000)
		const error = await result

		expect(error.output.statusCode).toBe(401)
		expect(forcedRefreshes).toBe(1)
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'one.example.com',
			'two.example.com'
		])
	})

	it.each([
		['only a url', () => Response.json({ url: 'https://example.com/media' })],
		['only a direct_path', () => Response.json({ direct_path: '/media' })],
		['a non-JSON body', () => new Response('<html>no</html>', { status: 200 })]
	])('treats a 200 with %s as invalid and uses the refreshed hosts', async (_name, first) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? first() : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'three.example.com') : conn('stale-auth', 'one.example.com', 'two.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'three.example.com'])
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('keeps every digit of a large fbid and forwards the metadata and dash urls', async () => {
		serve(
			() =>
				new Response(
					'{"url":"https://example.com/media","direct_path":"/media","fbid":1234567890123456789,' +
						'"metadata_url":"https://example.com/meta","dash_manifest_url":"https://example.com/dash"}',
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
		)

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({
			fbid: '1234567890123456789',
			metadataUrl: 'https://example.com/meta',
			dashManifestUrl: 'https://example.com/dash'
		})
	})

	it('keeps every digit of a large cover photo fbid', async () => {
		serve(
			() =>
				new Response('{"fbid":1234567890123456789,"meta_hmac":"hmac-token","ts":1700000000}', {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
		)

		const result = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'biz-cover-photo'
		})

		expect(result.fbid).toBe('1234567890123456789')
	})

	it('tries custom hosts first and only says retrying while a host is left', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const warns: string[] = []
		serve(() => new Response('{}', { status: 500 }))

		const result = makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }],
			warns
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)
		await advanceUploadTimers(1000)
		await result

		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'server.example.com'])
		expect(warns[0]).toContain('retrying')
		expect(warns[1]).not.toContain('retrying')
	})

	it('accepts a custom host with the explicit https default port', async () => {
		serve(() => ok())

		const result = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname: 'custom.example.com:443', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com'])
	})

	it.each([
		['[0:0:0:0:0:0:0:1]', '[::1]'],
		['[0:0:0:0:0:ffff:127.0.0.1]', '[::ffff:7f00:1]']
	])('accepts a custom IPv6 host in expanded form %s', async (hostname, canonical) => {
		serve(() => ok())

		const result = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname, maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).host)).toEqual([canonical])
	})

	it.each([
		['custom.example.com.', 'custom.example.com'],
		['custom.example.com.:8443', 'custom.example.com:8443'],
		['custom.example.com:8443.', 'custom.example.com:8443'],
		['custom.example.com.:8443.', 'custom.example.com:8443'],
		['[::1].', '[::1]'],
		['[::1]:8443.', '[::1]:8443']
	])('accepts a custom host with a trailing dot %s', async (hostname, canonical) => {
		serve(() => ok())

		const result = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname, maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).host)).toEqual([canonical])
	})

	it('accepts a public expanded IPv6 server host', async () => {
		serve(() => ok())

		const result = await upload(async () => conn('auth', '[2606:4700:4700:0:0:0:0:1111]'))

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['[2606:4700:4700::1111]'])
	})

	it.each([
		'0x7f000001',
		'0177.0.0.1',
		'2130706433',
		'127.1',
		'[::1%25eth0]',
		'[::1%eth0]',
		'[::ffff:0177.0.0.1]',
		'[::1]:0443',
		'[::1]:',
		'[::1].:8443',
		'example.com:0443',
		'example.com:08443',
		'example.com:',
		'example.com..',
		'example.com..:8443.',
		'localhost..:8443',
		'localhost..:8443.',
		'example%2ecom',
		'%65xample.com',
		'münchen.de',
		'example\u3002com',
		'example\uff0ecom'
	])('rejects a nonstandard custom host %s', async hostname => {
		serve(() => ok())

		const error = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname, maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('does not let custom hosts crowd out every server host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const warns: string[] = []
		serve(url => (new URL(url).hostname.startsWith('custom') ? new Response('{}', { status: 500 }) : ok()))
		const customUploadHosts = Array.from({ length: 32 }, (_, i) => ({
			hostname: `custom${i + 1}.example.com`,
			maxContentLengthBytes: 1024
		}))

		const result = makeUpload(
			async () => conn('auth', 'server.example.com'),
			customUploadHosts,
			warns
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		// 31 custom hosts, then the reserved server host; backoff 1, 2, then 4s
		for (let attempt = 1; attempt < 32; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(32)
		expect(hostnames[30]).toBe('custom31.example.com')
		expect(hostnames[31]).toBe('server.example.com')
	})

	it('gives fetch uploads a 60 second timeout by default, and none when turned off', async () => {
		const timeout = jest.spyOn(AbortSignal, 'timeout')
		const signals: (AbortSignal | undefined)[] = []
		globalThis.fetch = async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			signals.push(init?.signal ?? undefined)
			return ok()
		}

		try {
			await upload(async () => conn('auth', 'one.example.com'))
			// remaining time is computed from the wall clock, so a millisecond
			// ticking over must not flake this
			expect(timeout.mock.calls[0]?.[0]).toBeLessThanOrEqual(60_000)
			expect(timeout.mock.calls[0]?.[0]).toBeGreaterThan(59_000)
			expect(signals[0]).toBeInstanceOf(AbortSignal)

			await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
				fileEncSha256B64: 'abc',
				mediaType: 'image',
				timeoutMs: 0
			})
			expect(signals[1]).toBeUndefined()
		} finally {
			timeout.mockRestore()
		}
	})

	it('throws the status from the Node https transport too', async () => {
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				res.writeHead(413, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'too large' }))
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: { 'Content-Type': 'application/octet-stream' }
			}).catch(e => e)

			expect(error instanceof Boom).toBe(true)
			expect(error.output.statusCode).toBe(413)
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('uses a refreshed host before retrying the host that answered invalidly', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json({ url: 'https://example.com/media' }) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it.each([
		['no hosts', () => conn('fresh-auth')],
		['only the same host', () => conn('fresh-auth', 'one.example.com', 'one.example.com')]
	])('falls back to the same host when an invalid-response refresh offers %s', async (_name, refreshed) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json({ direct_path: '/media' }) : ok()))

		const result = upload(async force => (force ? refreshed() : conn('stale-auth', 'one.example.com')))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'one.example.com'])
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('does not retry a 401 host the refreshed connection no longer offers ahead of a new host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 401 }) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('does not retry the rejected auth when the 401 refresh fails', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 401 }) : ok()))

		const result = upload(async force => {
			if (force) {
				throw new Error('refresh unavailable')
			}

			return conn('stale-auth', 'one.example.com', 'two.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('fails with the 401 when its refresh fails and no other host is left', async () => {
		serve(() => new Response('{}', { status: 401 }))

		const error = await upload(async force => {
			if (force) {
				throw new Error('refresh unavailable')
			}

			return conn('stale-auth', 'one.example.com')
		}).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(401)
		expect(error.data).toMatchObject({ status: 401, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it.each([
		['500 then 401', [500, 401], ['one.example.com', 'two.example.com', 'two.example.com']],
		['401 then an invalid response', [401, 200], ['one.example.com', 'one.example.com', 'two.example.com']],
		['an invalid response then 401', [200, 401], ['one.example.com', 'two.example.com', 'two.example.com']]
	])('recovers from %s in sequence', async (_name, statuses, hostnames) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => {
			const status = statuses[call - 1]
			if (status === undefined) {
				return ok()
			}

			return status === 200 ? Response.json({ url: 'https://example.com/media' }) : new Response('{}', { status })
		})

		const result = upload(async force =>
			force
				? conn('fresh-auth', 'one.example.com', 'two.example.com')
				: conn('stale-auth', 'one.example.com', 'two.example.com')
		)
		await advanceUploadTimers(3000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(hostnames)
	})

	it('stops on a 507 that follows a 500', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => new Response('{}', { status: call === 1 ? 500 : 507 }))

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com', 'three.example.com')).catch(
			e => e
		)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.output.statusCode).toBe(507)
		expect(requestedUrls).toHaveLength(2)
	})

	it('deduplicates custom, server and refreshed hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 500 }) : ok()))

		const result = makeUpload(
			async () => conn('auth', 'custom.example.com', 'two.example.com', 'two.example.com'),
			[
				{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 },
				{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }
			]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'two.example.com'])
	})

	it('fails without an attempt when no upload host is offered', async () => {
		serve(() => ok())

		const error = await upload(async () => conn('auth')).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data).toEqual({ cause: 'No upload hosts available' })
		expect(requestedUrls).toHaveLength(0)
	})

	it('skips a malformed server hostname and uses the next host', async () => {
		serve(() => ok())

		await expect(upload(async () => conn('auth', 'bad host', 'one.example.com'))).resolves.toMatchObject({
			directPath: '/media'
		})
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com'])
	})

	it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		'rejects an invalid timeout (%s) before refreshing or uploading',
		async timeoutMs => {
			serve(() => ok())
			let refreshes = 0

			const error = await makeUpload(async () => {
				refreshes++
				return conn('auth', 'one.example.com')
			})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs }).catch(e => e)

			expect(error.output.statusCode).toBe(400)
			expect(refreshes).toBe(0)
			expect(requestedUrls).toHaveLength(0)
		}
	)

	it('rejects a missing file once, before refreshing or uploading', async () => {
		serve(() => ok())
		let refreshes = 0

		const error = await makeUpload(async () => {
			refreshes++
			return conn('auth', 'one.example.com', 'two.example.com')
		})(path.join(os.tmpdir(), 'missing-upload-file'), { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.code).toBe('ENOENT')
		expect(refreshes).toBe(0)
		expect(requestedUrls).toHaveLength(0)
	})

	it('rejects an invalid custom host and an unusable dispatcher before uploading', async () => {
		serve(() => ok())
		let refreshes = 0
		const refresh = async () => {
			refreshes++
			return conn('auth', 'one.example.com')
		}

		const customError = await makeUpload(refresh, [{ hostname: 'bad host', maxContentLengthBytes: 1024 }])(
			tempFilePath,
			{ fileEncSha256B64: 'abc', mediaType: 'image' }
		).catch(e => e)
		const dispatcherError = await makeUpload(refresh, [], [], {
			fetchAgent: { dispatch: () => {} } as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(customError.output.statusCode).toBe(400)
		expect(dispatcherError.output.statusCode).toBe(501)
		expect(refreshes).toBe(0)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		['a numeric url', { url: 123, direct_path: '/media' }],
		['a numeric direct_path', { url: 'https://example.com/media', direct_path: 123 }],
		['an empty url', { url: '', direct_path: '/media' }],
		['a direct_path without a leading slash', { url: 'https://example.com/media', direct_path: 'media/abc' }],
		['a direct_path starting with a double slash', { url: 'https://example.com/media', direct_path: '//media' }]
	])('treats a 200 with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json(body) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('drops malformed optional fields instead of forwarding them', async () => {
		serve(() =>
			Response.json({
				url: 'https://example.com/media',
				direct_path: '/media',
				handle: 123,
				metadata_url: 123,
				dash_manifest_url: false,
				thumbnail_info: { thumbnail_direct_path: 123, thumbnail_sha256: 456 }
			})
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result).toMatchObject({ mediaUrl: 'https://example.com/media', directPath: '/media' })
		expect(result.handle).toBeUndefined()
		expect(result.metadataUrl).toBeUndefined()
		expect(result.dashManifestUrl).toBeUndefined()
		expect(result.thumbnailDirectPath).toBeUndefined()
	})

	it.each([
		['a numeric meta_hmac', '{"fbid":123,"meta_hmac":456,"ts":1700000000}'],
		['a string ts', '{"fbid":123,"meta_hmac":"hmac","ts":"1700000000"}']
	])('treats a cover photo receipt with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1
				? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
				: new Response('{"fbid":123,"meta_hmac":"hmac","ts":1700000000}', {
						status: 200,
						headers: { 'Content-Type': 'application/json' }
					})
		)

		const result = makeUpload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ fbid: '123' })
		expect(requestedUrls).toHaveLength(2)
	})

	it.each([
		[
			'a lookalike inside a string',
			'{"note":"\\"fbid\\":111","url":"https://example.com/media","direct_path":"/media","fbid":1234567890123456789}',
			'1234567890123456789'
		],
		[
			'a string fbid',
			'{"url":"https://example.com/media","direct_path":"/media","fbid":"1234567890123456789"}',
			'1234567890123456789'
		],
		[
			'a duplicate fbid',
			'{"fbid":111,"url":"https://example.com/media","direct_path":"/media","fbid":1234567890123456789}',
			'1234567890123456789'
		]
	])('keeps %s exact as a string fbid', async (_name, body, fbid) => {
		serve(() => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({ fbid })
	})

	it.each([
		'{"url":"https://example.com/media","direct_path":"/media","fbid":-1234567890123456789}',
		'{"url":"https://example.com/media","direct_path":"/media","fbid":1.2345678901234567e21}'
	])('drops a malformed fbid token in %s', async body => {
		serve(() => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))

		const result = await upload(async () => conn('auth', 'one.example.com'))
		expect(result.directPath).toBe('/media')
		expect(result.fbid).toBeUndefined()
	})

	it('keeps a 413 status when the fetch error body breaks', async () => {
		serve(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('{"error":"too'))
							controller.error(new Error('body broke'))
						}
					}),
					{ status: 413 }
				)
		)

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data).toMatchObject({ status: 413, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it('refreshes after a 401 whose fetch error body breaks', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1
				? new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('unauthorized'))
								controller.error(new Error('body broke'))
							}
						}),
						{ status: 401 }
					)
				: ok()
		)

		const result = upload(async force =>
			force ? conn('fresh-auth', 'one.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('re-POSTs the file when fetch answers a 302 redirect', async () => {
		const inits: (RequestInit | undefined)[] = []
		const bodies: string[] = []
		serve(async (_url, call, init) => {
			inits.push(init)
			bodies.push(await new Response(init?.body as BodyInit).text())
			return call === 1
				? new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
				: ok()
		})

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({
			directPath: '/media'
		})
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
		expect(inits.map(init => init?.method)).toEqual(['POST', 'POST'])
		expect(inits.map(init => init?.redirect)).toEqual(['manual', 'manual'])
		expect(bodies).toEqual(['upload content', 'upload content'])
	})

	it('does not follow a 304 with a Location', async () => {
		serve(() => new Response(null, { status: 304, headers: { Location: 'https://two.example.com/upload' } }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data).toEqual({ status: 304, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it.each([413, 403, 507])(
		'tries the next host when a redirect target the connection never offered answers %s',
		async status => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			serve(url => {
				const { hostname } = new URL(url)
				if (hostname === 'one.example.com') {
					return new Response(null, {
						status: 302,
						headers: { Location: 'https://target.example.com/upload' }
					})
				}

				return hostname === 'target.example.com' ? new Response('{}', { status }) : ok()
			})

			const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
				'one.example.com',
				'target.example.com',
				'two.example.com'
			])
		}
	)

	it('stops at once when a same-host redirect target answers 413', async () => {
		serve((_url, call) =>
			call === 1
				? new Response(null, { status: 302, headers: { Location: 'https://one.example.com/again' } })
				: new Response('{}', { status: 413 })
		)

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data).toEqual({ status: 413, hostname: 'one.example.com' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'one.example.com'])
	})

	it('stops at once when the redirect target is the next offered host and answers 413', async () => {
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
				: new Response('{}', { status: 413 })
		)

		const error = await upload(async () =>
			conn('auth', 'one.example.com', 'two.example.com', 'three.example.com')
		).catch(e => e)

		expect(error.data).toEqual({ status: 413, hostname: 'two.example.com' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('stops at once when the redirect target is an offered host with a port answering 507', async () => {
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://two.example.com:8443/upload' } })
				: new Response('{}', { status: 507 })
		)

		const error = await upload(async () =>
			conn('auth', 'one.example.com', 'two.example.com:8443', 'three.example.com')
		).catch(e => e)

		expect(error.data).toEqual({ status: 507, hostname: 'two.example.com' })
		expect(requestedUrls.map(url => new URL(url).host)).toEqual(['one.example.com', 'two.example.com:8443'])
	})

	it('stops at once when the redirect target is an offered credential-shaped host answering 507', async () => {
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://token.example.com/upload' } })
				: new Response('{}', { status: 507 })
		)

		const error = await upload(async () =>
			conn('auth', 'one.example.com', 'token.example.com', 'three.example.com')
		).catch(e => e)

		expect(error.data).toEqual({ status: 507 })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'token.example.com'])
	})

	it('tries the server hosts after a server host redirects to a custom host answering 413', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => {
			const { hostname } = new URL(url)
			if (hostname === 'one.example.com') {
				return new Response(null, { status: 302, headers: { Location: 'https://custom.example.com/upload' } })
			}

			return hostname === 'custom.example.com' ? new Response('{}', { status: 413 }) : ok()
		})

		const result = makeUpload(
			async () => conn('auth', 'one.example.com', 'two.example.com'),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(3000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'custom.example.com',
			'one.example.com',
			'custom.example.com',
			'two.example.com'
		])
	})

	it('stops at once when a custom host redirects to an offered server host answering 413', async () => {
		serve(url => {
			const { hostname } = new URL(url)
			if (hostname === 'custom.example.com') {
				return new Response(null, { status: 302, headers: { Location: 'https://one.example.com/upload' } })
			}

			return new Response('{}', { status: 413 })
		})

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com', 'two.example.com'),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data).toEqual({ status: 413, hostname: 'one.example.com' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'one.example.com'])
	})

	it('does not let a dispatcher fake the answering host through error data', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const origins: string[] = []
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { origin: string; body?: Readable }) => {
				origins.push(options.origin)
				options.body?.resume()
				if (options.origin === 'https://one.example.com') {
					return {
						statusCode: 302,
						headers: { location: 'https://target.example.com/upload' },
						body: Readable.from(['redirecting'])
					}
				}

				if (options.origin === 'https://target.example.com') {
					throw new Boom('Media upload failed with status 413', {
						statusCode: 413,
						data: { status: 413, hostname: 'two.example.com' }
					})
				}

				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(origins).toEqual(['https://one.example.com', 'https://target.example.com', 'https://two.example.com'])
	})

	it.each([413, 429, 507])(
		'tries the next host when a same-host redirect to an unoffered port answers %s',
		async status => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			serve(url => {
				const { host } = new URL(url)
				if (host === 'one.example.com') {
					return new Response(null, {
						status: 302,
						headers: { Location: 'https://one.example.com:8443/upload' }
					})
				}

				return host === 'one.example.com:8443' ? new Response('{}', { status }) : ok()
			})

			const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(requestedUrls.map(url => new URL(url).host)).toEqual([
				'one.example.com',
				'one.example.com:8443',
				'two.example.com'
			])
		}
	)

	it('tries the server hosts after a custom host redirects to its own unoffered port answering 413', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => {
			const { host } = new URL(url)
			if (host === 'custom.example.com') {
				return new Response(null, {
					status: 302,
					headers: { Location: 'https://custom.example.com:8443/upload' }
				})
			}

			return host === 'custom.example.com:8443' ? new Response('{}', { status: 413 }) : ok()
		})

		const result = makeUpload(
			async () => conn('auth', 'one.example.com'),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).host)).toEqual([
			'custom.example.com',
			'custom.example.com:8443',
			'one.example.com'
		])
	})

	it('stops at once when a same-authority redirect spelled with a root dot and default port answers 413', async () => {
		serve((_url, call) =>
			call === 1
				? new Response(null, { status: 302, headers: { Location: 'https://one.example.com.:443/again' } })
				: new Response('{}', { status: 413 })
		)

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data).toEqual({ status: 413, hostname: 'one.example.com' })
		expect(requestedUrls.map(url => new URL(url).host)).toEqual(['one.example.com', 'one.example.com.'])
	})

	it.each(['204', 'a truncated body'])(
		'refreshes past an unoffered redirect target answering %s instead of retrying the offered host',
		async kind => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			serve(url => {
				const { hostname } = new URL(url)
				if (hostname === 'one.example.com') {
					return new Response(null, {
						status: 302,
						headers: { Location: 'https://target.example.com/upload' }
					})
				}

				if (hostname === 'target.example.com') {
					return kind === '204' ? new Response(null, { status: 204 }) : new Response('x'.repeat(1024 * 1024 + 1))
				}

				return new Response(null, { status: 204 })
			})

			const result = upload(async force =>
				force
					? conn('fresh-auth', 'one.example.com', 'two.example.com')
					: conn('auth', 'one.example.com', 'two.example.com')
			).catch(e => e)
			await advanceUploadTimers(1000)

			const error = await result
			expect(error.data).toMatchObject({ status: 502, hostname: 'two.example.com' })
			expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
				'one.example.com',
				'target.example.com',
				'two.example.com'
			])
		}
	)

	it('falls back to the answering offered host after its invalid response, behind untried hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const calls = new Map<string, number>()
		serve(url => {
			const { hostname } = new URL(url)
			const call = (calls.get(hostname) ?? 0) + 1
			calls.set(hostname, call)
			if (hostname === 'one.example.com') {
				return new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
			}

			if (hostname === 'two.example.com' && call === 1) {
				return Response.json({})
			}

			return hostname === 'three.example.com' ? Response.json({}) : ok()
		})

		const result = upload(async force =>
			force
				? conn('fresh-auth', 'one.example.com', 'two.example.com', 'three.example.com')
				: conn('auth', 'one.example.com', 'two.example.com', 'three.example.com')
		)
		await advanceUploadTimers(1000)
		await advanceUploadTimers(2000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'two.example.com',
			'three.example.com',
			'two.example.com'
		])
	})

	it('refreshes past an unoffered redirect target answering 401 instead of retrying the offered host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => {
			const { hostname } = new URL(url)
			if (hostname === 'one.example.com') {
				return new Response(null, {
					status: 302,
					headers: { Location: 'https://target.example.com/upload' }
				})
			}

			return hostname === 'target.example.com' ? new Response('{}', { status: 401 }) : ok()
		})

		const result = upload(async force =>
			force
				? conn('fresh-auth', 'one.example.com', 'two.example.com')
				: conn('auth', 'one.example.com', 'two.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'target.example.com',
			'two.example.com'
		])
	})

	it('queues an offered redirect recipient answering 401 behind untried hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const calls = new Map<string, number>()
		serve(url => {
			const { hostname } = new URL(url)
			const call = (calls.get(hostname) ?? 0) + 1
			calls.set(hostname, call)
			if (hostname === 'one.example.com') {
				return new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
			}

			return hostname === 'two.example.com' ? new Response('{}', { status: call === 1 ? 401 : 413 }) : ok()
		})

		const result = upload(async force =>
			force
				? conn('fresh-auth', 'one.example.com', 'two.example.com', 'three.example.com')
				: conn('auth', 'one.example.com', 'two.example.com', 'three.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'two.example.com',
			'three.example.com'
		])
	})

	it('falls back to the answering offered host when the refresh offers no server host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const calls = new Map<string, number>()
		serve(url => {
			const { hostname } = new URL(url)
			const call = (calls.get(hostname) ?? 0) + 1
			calls.set(hostname, call)
			if (hostname === 'one.example.com') {
				return new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
			}

			return call === 1 ? new Response(null, { status: 204 }) : ok()
		})

		const result = upload(async force =>
			force ? conn('fresh-auth') : conn('auth', 'one.example.com', 'two.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'two.example.com',
			'two.example.com'
		])
	})

	it('fails over instead of following a redirect to an authority the queue cannot name', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://bad_host.example.com/upload' } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('does not report a hostname a dispatcher invented in error data', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				throw new Boom('Media upload failed with status 413', {
					statusCode: 413,
					data: { status: 413, hostname: 'two.example.com' }
				})
			}
		}

		const error = await makeUpload(async () => conn('auth', 'token.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data).toEqual({ status: 413 })
	})

	it('reports the answering host, not a hostname a dispatcher invented, when no host remains', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { origin: string; body?: Readable }) => {
				options.body?.resume()
				if (options.origin === 'https://one.example.com') {
					return {
						statusCode: 302,
						headers: { location: 'https://target.example.com/upload' },
						body: Readable.from(['redirecting'])
					}
				}

				throw new Boom('Media upload failed with status 413', {
					statusCode: 413,
					data: { status: 413, hostname: 'fake.example.com' }
				})
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data).toMatchObject({ status: 413, hostname: 'target.example.com' })
	})

	it('does not carry the raw answering authority on the error a direct caller holds', async () => {
		const hostsSeen: string[] = []
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				const host = req.headers.host ?? ''
				hostsSeen.push(host)
				if (host === 'one.example.com') {
					res.writeHead(302, { Location: 'https://token.example.com:8443/upload' })
					res.end()
				} else {
					res.writeHead(413, { 'Content-Type': 'application/json' })
					res.end('{}')
				}
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			class PlainAgent extends https.Agent {
				createConnection() {
					return net.connect(port, '127.0.0.1')
				}
			}

			const error = await uploadWithNodeHttp({
				url: 'https://one.example.com/upload',
				filePath: tempFilePath,
				headers: {},
				agent: new PlainAgent() as unknown as https.Agent
			}).catch(e => e)

			expect(hostsSeen).toEqual(['one.example.com', 'token.example.com:8443'])
			expect(error.data).toEqual({ status: 413 })
			const symbolValues = Object.getOwnPropertySymbols(error).map(symbol => String(error[symbol]))
			expect(symbolValues.join(' ')).not.toContain('token.example.com')
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('reports the redirect target, not the offered host, when no host remains after its 413', async () => {
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://target.example.com/upload' } })
				: new Response('{}', { status: 413 })
		)

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data).toMatchObject({ status: 413, hostname: 'target.example.com' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'target.example.com'])
	})

	it('tries the next host on the Node transport when an unoffered redirect target answers 413', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const hostsSeen: string[] = []
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				const host = req.headers.host ?? ''
				hostsSeen.push(host)
				if (host === 'one.example.com') {
					res.writeHead(302, { Location: 'https://target.example.com/upload' })
					res.end()
				} else if (host === 'target.example.com') {
					res.writeHead(413, { 'Content-Type': 'application/json' })
					res.end('{}')
				} else {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end('{"url":"https://example.com/media","direct_path":"/media"}')
				}
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			class PlainAgent extends https.Agent {
				createConnection() {
					return net.connect(port, '127.0.0.1')
				}
			}

			const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
				fetchAgent: new PlainAgent() as unknown as SocketConfig['fetchAgent']
			})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(hostsSeen).toEqual(['one.example.com', 'target.example.com', 'two.example.com'])
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('tries the next host on the dispatcher when an unoffered redirect target answers 413', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const origins: string[] = []
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { origin: string; body?: Readable }) => {
				origins.push(options.origin)
				options.body?.resume()
				if (options.origin === 'https://one.example.com') {
					return {
						statusCode: 302,
						headers: { location: 'https://target.example.com/upload' },
						body: Readable.from(['redirecting'])
					}
				}

				if (options.origin === 'https://target.example.com') {
					return { statusCode: 413, headers: {}, body: Readable.from(['{}']) }
				}

				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(origins).toEqual(['https://one.example.com', 'https://target.example.com', 'https://two.example.com'])
	})

	it('tries the next host after five fetch redirects on one host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'https://one.example.com/again' } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(7)
		expect(new URL(requestedUrls[6]!).hostname).toBe('two.example.com')
	})

	it('treats an oversized 200 body as invalid instead of buffering it whole', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('carries a sanitized server reason on a stop-early error', async () => {
		serve(() =>
			Response.json(
				{ error: 'refused https://one.example.com/upload?auth=secret-token for this file' },
				{ status: 413 }
			)
		)

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data).toMatchObject({ status: 413, hostname: 'one.example.com' })
		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
		expect(error.data.reason).not.toContain('https://')
	})

	it('carries the last status, host, reason and cause when every host fails', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1 ? new Response('{}', { status: 500 }) : Response.json({ error: 'try later' }, { status: 503 })
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data).toMatchObject({
			status: 503,
			hostname: 'two.example.com',
			reason: 'try later',
			cause: 'Media upload failed with status 503'
		})
	})

	it('does not log the upload URL or its auth on a network error', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const warns: string[] = []
		const warnObjects: unknown[] = []
		serve((_url, call) => {
			if (call === 1) {
				throw new Error('fetch failed for https://one.example.com/upload?auth=secret-token')
			}

			return ok()
		})

		const result = makeUpload(
			async () => conn('secret-token', 'one.example.com', 'two.example.com'),
			[],
			warns,
			{},
			warnObjects
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(JSON.stringify(warnObjects)).not.toContain('secret-token')
		expect(JSON.stringify(warnObjects)).not.toContain('https://')
		expect(warns[0]).toContain('retrying')
	})

	it('keeps a 413 status when the Node error body breaks', async () => {
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': '100' })
				res.write('{"error":"too')
				// let the headers reach the client first, then break the body
				setTimeout(() => res.socket?.destroy(), 50)
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: { 'Content-Type': 'application/octet-stream' }
			}).catch(e => e)

			expect(error instanceof Boom).toBe(true)
			expect(error.output.statusCode).toBe(413)
			expect(error.data).toMatchObject({ status: 413, hostname: '127.0.0.1' })
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('re-POSTs through the Node transport on a 302 and stops on a 304 or a fragment Location', async () => {
		const methods: (string | undefined)[] = []
		const server = http.createServer((req, res) => {
			methods.push(req.method)
			req.resume()
			req.on('end', () => {
				if (req.url === '/redirect') {
					res.writeHead(302, { Location: '/target' })
					res.end('redirecting')
				} else if (req.url === '/fragment') {
					res.writeHead(302, { Location: '#frag' })
					res.end('redirecting')
				} else if (req.url === '/not-modified') {
					res.writeHead(304, { Location: '/target' })
					res.end()
				} else {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end('{"url":"https://example.com/media","direct_path":"/media"}')
				}
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			await expect(
				uploadWithNodeHttp({
					url: `http://127.0.0.1:${port}/redirect`,
					filePath: tempFilePath,
					headers: { 'Content-Type': 'application/octet-stream' }
				})
			).resolves.toMatchObject({ direct_path: '/media' })
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/not-modified`,
				filePath: tempFilePath,
				headers: { 'Content-Type': 'application/octet-stream' }
			}).catch(e => e)

			const fragmentError = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/fragment`,
				filePath: tempFilePath,
				headers: { 'Content-Type': 'application/octet-stream' }
			}).catch(e => e)

			expect(methods).toEqual(['POST', 'POST', 'POST', 'POST'])
			expect(error.data).toMatchObject({ status: 304, hostname: '127.0.0.1' })
			expect(fragmentError.data).toMatchObject({ status: 302, hostname: '127.0.0.1' })
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('keeps a dispatcher status when its error body breaks, and re-POSTs its redirects', async () => {
		const requests: { origin: string; path: string; method: string }[] = []
		let call = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { origin: string; path: string; method: string; body?: Readable }) => {
				call++
				requests.push({ origin: options.origin, path: options.path, method: options.method })
				options.body?.resume()
				if (call === 1) {
					return {
						statusCode: 413,
						headers: {},
						body: Readable.from(
							(async function* () {
								yield Buffer.from('{"error":"too')
								throw new Error('body broke')
							})()
						)
					}
				}

				if (call === 2) {
					return {
						statusCode: 302,
						headers: { location: 'https://two.example.com/upload' },
						body: Readable.from(['redirecting'])
					}
				}

				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}
		const uploadWithDispatcherAgent = () =>
			makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
				fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
			})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		const error = await uploadWithDispatcherAgent().catch(e => e)
		expect(error.output.statusCode).toBe(413)
		expect(error.data).toMatchObject({ status: 413, hostname: 'one.example.com' })

		await expect(uploadWithDispatcherAgent()).resolves.toMatchObject({ directPath: '/media' })
		expect(requests.map(request => request.method)).toEqual(['POST', 'POST', 'POST'])
		expect(requests[2]?.origin).toBe('https://two.example.com')
	})
	it('tries the server hosts after a custom host answers 413', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => (new URL(url).hostname === 'custom.example.com' ? new Response('{}', { status: 413 }) : ok()))

		const result = makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'server.example.com'])
	})

	it('does not follow an https to http redirect, and tries the next host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'http://one.example.com/upload' } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('tries the next host when a redirect Location is broken', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: 'ftp://one.example.com/upload' } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('deduplicates hostnames that differ only in case or a trailing dot, and skips private server hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 500 }) : ok()))

		const result = upload(async () =>
			conn('auth', '127.0.0.1', 'ONE.example.com.', 'one.example.com', 'two.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('deduplicates a trailing dot before a port against the same host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 500 }) : ok()))

		const result = upload(async () =>
			conn('auth', 'example.com.:8443', 'example.com:8443', 'example.com.:8443.', 'two.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).host)).toEqual(['example.com:8443', 'two.example.com'])
	})

	it('deduplicates a custom host with a trailing dot and default port against the server host', async () => {
		serve(() => new Response('{}', { status: 500 }))

		const error = await makeUpload(
			async () => conn('auth', 'example.com'),
			[{ hostname: 'example.com.:443', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(requestedUrls.map(url => new URL(url).host)).toEqual(['example.com'])
	})

	it.each([
		['[0:0:0:0:0:0:0:1]', '[::1]', '[::1]'],
		['[::1]:8443', '[0:0:0:0:0:0:0:1]:8443', '[::1]:8443'],
		['[::1]:443', '[::1]', '[::1]']
	])('does not retry a server IPv6 host the custom host already names as %s', async (custom, server, canonical) => {
		serve(() => new Response('{}', { status: 500 }))

		const error = await makeUpload(
			async () => conn('auth', server),
			[{ hostname: custom, maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(requestedUrls.map(url => new URL(url).host)).toEqual([canonical])
	})

	it.each([
		'auth: secret-token',
		'"auth":"secret-token"',
		'Bearer secret-token',
		'auth%3Dsecret-token',
		'authorization: secret-token'
	])('redacts %s from a server reason', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		'Cookie: first=first-secret; second=second-secret',
		'"cookie":"first=first-secret; second=second-secret"',
		'Set-Cookie: first=first-secret; second=second-secret'
	])('redacts every cookie pair in %s from a server reason', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('first-secret')
		expect(error.data.reason).not.toContain('second-secret')
	})

	it('treats a cover answer without a receipt as invalid and tries the next host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1
				? ok()
				: new Response('{"fbid":123,"meta_hmac":"hmac","ts":1700000000}', {
						status: 200,
						headers: { 'Content-Type': 'application/json' }
					})
		)

		const result = makeUpload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ fbid: '123' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('retries the next host when a dispatcher upload answers 501', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let call = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				call++
				options.body?.resume()
				return call === 1
					? { statusCode: 501, headers: {}, body: Readable.from(['{}']) }
					: {
							statusCode: 200,
							headers: {},
							body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
						}
			}
		}

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(call).toBe(2)
	})

	it('does not consume the file before a dispatcher is ready to send it', async () => {
		const received: Buffer[] = []
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				// a busy pool can hold the request before anything reads the body;
				// observing progress must not drain the file in the meantime
				await new Promise(resolve => setTimeout(resolve, 50))
				for await (const chunk of options.body ?? []) {
					received.push(chunk as Buffer)
				}

				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}

		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(Buffer.concat(received).toString()).toBe('upload content')
	})

	it('keeps one fetch deadline across redirects and sends a Content-Length', async () => {
		const timeout = jest.spyOn(AbortSignal, 'timeout')
		const inits: (RequestInit | undefined)[] = []
		serve((_url, call, init) => {
			inits.push(init)
			return call === 1
				? new Response(null, { status: 302, headers: { Location: 'https://two.example.com/upload' } })
				: ok()
		})

		try {
			await upload(async () => conn('auth', 'one.example.com'))
			const limits = timeout.mock.calls.map(([ms]) => ms)
			expect(limits).toHaveLength(2)
			expect(limits[0]).toBeLessThanOrEqual(60_000)
			expect(limits[0]).toBeGreaterThan(59_000)
			expect(limits[1]).toBeLessThanOrEqual(limits[0]!)
			expect((inits[0]?.headers as Record<string, string>)['Content-Length']).toBe(
				String(Buffer.byteLength('upload content'))
			)
		} finally {
			timeout.mockRestore()
		}
	})

	it('force-refreshes once when the cached media connection has no auth', async () => {
		serve(() => ok())
		const refreshes: boolean[] = []

		const result = await upload(async force => {
			refreshes.push(force)
			return force ? conn('auth', 'one.example.com') : { ...conn('', 'one.example.com') }
		})

		expect(result.directPath).toBe('/media')
		expect(refreshes).toEqual([false, true])
	})

	it('caps the backoff at four seconds from the fifth attempt on', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call < 6 ? new Response('{}', { status: 500 }) : ok()))

		const result = upload(async () =>
			conn(
				'auth',
				'one.example.com',
				'two.example.com',
				'three.example.com',
				'four.example.com',
				'five.example.com',
				'six.example.com'
			)
		)
		await advanceUploadTimers(1000 + 2000 + 4000 + 4000)
		expect(requestedUrls).toHaveLength(5)
		await advanceUploadTimers(3999)
		expect(requestedUrls).toHaveLength(5)
		await advanceUploadTimers(1)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(6)
	})

	it.each([
		['a private host', 'https://127.0.0.1:8443/upload'],
		['an IPv4-mapped private host', 'https://[::ffff:7f00:1]/upload'],
		['userinfo', 'https://user:pass@two.example.com/upload']
	])('does not follow a redirect to %s, and tries the next host', async (_name, location) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url =>
			new URL(url).hostname === 'one.example.com'
				? new Response(null, { status: 302, headers: { Location: location } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it.each(['https://127.0.0.1/upload', 'https://localhost.:8443/upload', 'https://[0:0:0:0:0:0:0:1]/upload'])(
		'does not let a public custom host redirect the upload to a private host %s',
		async location => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			serve(url =>
				new URL(url).hostname === 'custom.example.com'
					? new Response(null, { status: 302, headers: { Location: location } })
					: ok()
			)

			const result = makeUpload(
				async () => conn('auth', 'server.example.com'),
				[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
			)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'server.example.com'])
		}
	)

	it('lets a private custom host redirect within private hosts', async () => {
		serve((_url, call) =>
			call === 1 ? new Response(null, { status: 302, headers: { Location: 'https://[::1]/upload' } }) : ok()
		)

		const result = await makeUpload(async () => conn('auth'), [{ hostname: '127.0.0.1', maxContentLengthBytes: 1024 }])(
			tempFilePath,
			{ fileEncSha256B64: 'abc', mediaType: 'image' }
		)

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['127.0.0.1', '[::1]'])
	})

	it('skips private server hosts in every literal form', async () => {
		serve(() => ok())

		const result = await upload(async () =>
			conn(
				'auth',
				'localhost:8443',
				'localhost.:8443',
				'localhost..:8443',
				'foo.localhost',
				'foo.localhost.:8443',
				'127.0.0.1.:8443',
				'[::1]:8443',
				'[0:0:0:0:0:0:0:1]',
				'[0:0:0:0:0:0:0:1]:8443',
				'[::ffff:127.0.0.1]',
				'[::ffff:0:127.0.0.1]',
				'[::127.0.0.1]',
				'[64:ff9b::127.0.0.1]',
				'[fd00::1]',
				'[fe90::1]',
				'[::]',
				'0.0.0.1',
				'[::ffff:7f00:1]',
				'100.64.1.1',
				'10.1.2.3',
				'169.254.1.1',
				'172.16.0.1',
				'192.0.0.1',
				'192.0.2.1',
				'192.168.1.1',
				'198.18.0.1',
				'198.51.100.1',
				'203.0.113.1',
				'224.0.0.1',
				'[ff02::1]',
				'[100::1]',
				'[2001:db8::1]',
				'[2001:10::1]',
				'[2001:20::1]',
				'[64:ff9b:1::1]',
				'[2001:2::1]',
				'[fec0::1]',
				'[2001::1]',
				'[2002:7f00:1::]',
				'one.example.com'
			)
		)

		expect(result.directPath).toBe('/media')
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com'])
	})

	it.each([
		'Cookie: a="first-secret"; sid=second-secret',
		'Cookie: a=first-secret\n\tsecond=second-secret',
		'Authorization: Token secret-token',
		'Authorization: Digest username="u", response="secret-token"',
		'Authorization: Bearer "secret-token"',
		'Cookie\u000b: a=secret-token'
	])('redacts %s from a server reason', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret')
	})

	it('retries a transient stat failure in place instead of failing the upload', async () => {
		serve(() => ok())
		const original = fs.promises.stat.bind(fs.promises)
		let calls = 0
		const stat = jest.spyOn(fs.promises, 'stat').mockImplementation(async (...args: Parameters<typeof original>) => {
			calls++
			if (calls < 3) {
				throw Object.assign(new Error('too many open files'), { code: 'EMFILE' })
			}

			return original(...args)
		})

		try {
			const result = await upload(async () => conn('auth', 'one.example.com'))
			expect(result.directPath).toBe('/media')
			expect(calls).toBe(3)
			expect(requestedUrls).toHaveLength(1)
		} finally {
			stat.mockRestore()
		}
	})

	it.each([
		['EMFILE', 3],
		['ELOOP', 1]
	])('stops after %s stat failures without uploading', async (code, attempts) => {
		serve(() => ok())
		let calls = 0
		const stat = jest.spyOn(fs.promises, 'stat').mockImplementation(async () => {
			calls++
			throw Object.assign(new Error('stat failed'), { code })
		})

		try {
			const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
			expect(error.code).toBe(code)
			expect(calls).toBe(attempts)
			expect(requestedUrls).toHaveLength(0)
		} finally {
			stat.mockRestore()
		}
	})

	it('does not retry a de-listed host with fresh auth after a 401', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => new Response('{}', { status: call === 1 ? 500 : 401 }))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'one.example.com') : conn('stale-auth', 'one.example.com', 'two.example.com')
		).catch(e => e)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(401)
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('does not retry a de-listed host after an invalid response', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 500 }) : Response.json({ direct_path: '/media' })))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'one.example.com') : conn('stale-auth', 'one.example.com', 'two.example.com')
		).catch(e => e)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(502)
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('falls back to the same host when a 401 refresh offers no hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 401 }) : ok()))

		const result = upload(async force => (force ? conn('fresh-auth') : conn('stale-auth', 'one.example.com')))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'one.example.com'])
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('treats a direct_path and handle answer without a url as invalid', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json({ direct_path: '/media', handle: 'h' }) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('fails with 502 when every host answers invalidly', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(() => Response.json({ direct_path: '/media' }))

		const result = upload(async force =>
			force
				? conn('fresh-auth', 'one.example.com', 'two.example.com')
				: conn('stale-auth', 'one.example.com', 'two.example.com')
		).catch(e => e)
		await advanceUploadTimers(1000)
		await advanceUploadTimers(2000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(502)
		expect(requestedUrls).toHaveLength(3)
	})

	it.each([
		'auth_token=secret-token',
		'refresh_token: secret-token',
		'"id_token":"secret-token"',
		'media-id=secret-token',
		'Cook\u0001ie: sid=secret-token',
		'Author\u0001ization: Token secret-token',
		'Cookie2: sid=secret-token; other=secret-token',
		'Bear\u0001er secret-token',
		'auth_token="secret-token with space"',
		'auth%253dsecret-token'
	])('redacts %s from a server reason', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it('uploads through the Node transport to a bracketed IPv6 host', async () => {
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end('{"url":"https://example.com/media","direct_path":"/media"}')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '::1', resolve))
		try {
			const { port } = server.address() as { port: number }
			await expect(
				uploadWithNodeHttp({
					url: `http://[::1]:${port}/upload`,
					filePath: tempFilePath,
					headers: { 'Content-Type': 'application/octet-stream' }
				})
			).resolves.toMatchObject({ direct_path: '/media' })
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('force-refreshes when no cached server host is usable, even with a custom host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => (new URL(url).hostname === 'custom.example.com' ? new Response('{}', { status: 500 }) : ok()))
		const refreshes: boolean[] = []

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'server.example.com') : conn('stale-auth', 'localhost')
			},
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com', 'server.example.com'])
	})

	it('stops sending the file when the Node transport gets an early error response', async () => {
		const bigFilePath = path.join(os.tmpdir(), `test-upload-early-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFilePath, Buffer.alloc(32 * 1024 * 1024, 7))
		let socketClosed = false
		const server = http.createServer((req, res) => {
			// answer before reading the body and hold the socket open, so only
			// the client destroying its request can close this connection
			req.socket.on('close', () => {
				socketClosed = true
			})
			res.writeHead(413, { 'Content-Type': 'application/json' })
			res.end('{"error":"too large"}')
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: bigFilePath,
				headers: { 'Content-Type': 'application/octet-stream' },
				timeoutMs: 0
			}).catch(e => e)

			expect(error.output.statusCode).toBe(413)
			for (let i = 0; i < 100 && !socketClosed; i++) {
				await new Promise(resolve => setTimeout(resolve, 10))
			}

			expect(socketClosed).toBe(true)
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
			await fs.promises.unlink(bigFilePath).catch(() => {})
		}
	})

	it('does not deadlock a Node redirect behind a maxSockets:1 agent', async () => {
		const bigFilePath = path.join(os.tmpdir(), `test-upload-redirect-agent-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFilePath, Buffer.alloc(8 * 1024 * 1024, 7))
		let calls = 0
		const server = http.createServer((req, res) => {
			calls++
			if (calls === 1) {
				// answer the redirect before reading the file: this leg's
				// request never finishes sending, so only destroying it
				// frees the single agent socket for the target leg
				res.writeHead(307, { location: '/target' })
				res.end()
				return
			}

			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end('{"url":"https://example.com/media","direct_path":"/media"}')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const agent = new http.Agent({ maxSockets: 1 })
		try {
			const { port } = server.address() as { port: number }
			const result = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: bigFilePath,
				headers: { 'Content-Type': 'application/octet-stream' },
				timeoutMs: 5000,
				agent: agent as never
			})

			expect(result?.direct_path).toBe('/media')
			expect(calls).toBe(2)
		} finally {
			agent.destroy()
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
			await fs.promises.unlink(bigFilePath).catch(() => {})
		}
	})

	it('treats a stalled fetch response body as a timeout, not an invalid response', async () => {
		const refreshes: boolean[] = []
		serve(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('{"url":"https://example.com/media"'))
						}
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
		)

		const error = await makeUpload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com')
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 50 }).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).toBe('Upload timeout')
		expect(refreshes).toEqual([false])
		expect(requestedUrls).toHaveLength(1)
	})

	it('still uploads through a custom host when that force-refresh fails', async () => {
		serve(() => ok())
		const refreshes: boolean[] = []

		const result = await makeUpload(
			async force => {
				refreshes.push(force)
				if (force) {
					throw new Error('refresh failed')
				}

				return conn('stale-auth', 'localhost')
			},
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com'])
	})

	it('keeps the terminal shape while hosts remain, and the final shape once none do', async () => {
		serve(() => Response.json({ error: 'too large' }, { status: 413 }))

		const early = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		expect(early.message).toBe('Media upload failed with status 413')
		expect(requestedUrls).toHaveLength(1)

		requestedUrls = []
		const exhausted = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(exhausted.message).toBe('Media upload failed on all hosts')
		expect(exhausted.output.statusCode).toBe(413)
		expect(exhausted.data).toMatchObject({ status: 413, hostname: 'one.example.com', reason: 'too large' })
		expect(exhausted.data.cause).toBe('Media upload failed with status 413')
	})

	it.each([
		'auth="secret-token',
		"auth='secret-token",
		'auth_token="secret-token',
		'auth="secret-token\'',
		'auth="abc\\"secret-token"',
		'auth="abc"secret-token',
		'auth=abc"secret-token"',
		'auth=\\"secret-token\\"',
		'au\u0085th=secret-token',
		'auth\u0001secret-token',
		'Bearer\u0001secret-token',
		'auth="a secret-token"'
	])('redacts the malformed quoted credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it('redacts a quoted credential whose closing quote the input slice cuts off', async () => {
		const reason = `refused auth="secret-token${'x'.repeat(4080)}"`
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a long tab run', `auth${'\t'.repeat(4091)};`],
		['a repeated credential stem', 'auth'.repeat(1000)],
		['a long compound prefix', `${'x'.repeat(64)}auth${'\t'.repeat(500)};`],
		['a control-split name', 'a\u0001'.repeat(2048)]
	])('sanitizes %s without backtracking', async (_name, reason) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const started = Date.now()
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(Date.now() - started).toBeLessThan(2000)
	})

	it.each([
		['a backslash direct_path', { url: 'https://example.com/media', direct_path: '/\\evil.example/media' }],
		['a non-URL url', { url: 'not a url', direct_path: '/media' }]
	])('treats a 200 with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json(body) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it.each([
		{ thumbnail_direct_path: '//evil.example/thumb', thumbnail_sha256: Buffer.alloc(32).toString('base64') },
		{ thumbnail_direct_path: '/thumb', thumbnail_sha256: 'not-base64!' },
		{ thumbnail_direct_path: '/thumb', thumbnail_sha256: Buffer.alloc(16).toString('base64') }
	])('drops a malformed thumbnail pair instead of forwarding it', async thumbnail_info => {
		serve(() => ok({ thumbnail_info }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(result.thumbnailDirectPath).toBeUndefined()
		expect(result.thumbnailSha256).toBeUndefined()
	})

	it('does not force-refresh when a custom host already names the only server host', async () => {
		serve(() => new Response('{}', { status: 500 }))
		const refreshes: boolean[] = []

		const error = await makeUpload(
			async force => {
				refreshes.push(force)
				return conn('auth', 'example.com')
			},
			[{ hostname: 'example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(refreshes).toEqual([false])
		expect(requestedUrls).toHaveLength(1)
	})

	it('falls back to the current host when a refresh offers no server host, despite a custom host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => {
			const hostname = new URL(url).hostname
			if (hostname === 'custom.example.com') {
				return new Response('{}', { status: 500 })
			}

			return requestedUrls.filter(u => new URL(u).hostname === 'server.example.com').length === 1
				? new Response('{}', { status: 401 })
				: ok()
		})

		const result = makeUpload(
			async force => (force ? conn('fresh-auth', 'localhost') : conn('stale-auth', 'server.example.com')),
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(3000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'custom.example.com',
			'server.example.com',
			'server.example.com'
		])
		expect(requestedUrls[2]).toContain('auth=fresh-auth')
	})

	it('treats a stalled fetch body without a reader as a timeout', async () => {
		const refreshes: boolean[] = []
		serve(
			() =>
				({
					status: 200,
					headers: new Headers(),
					body: {},
					text: () => new Promise<string>(() => {})
				}) as unknown as Response
		)

		const error = await makeUpload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com')
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 50 }).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).toBe('Upload timeout')
		expect(refreshes).toEqual([false])
	})

	it.each([
		['an out-of-range ts', '{"fbid":123,"meta_hmac":"hmac","ts":1000000000000000000000}'],
		['an out-of-range fbid', '{"fbid":99999999999999999999,"meta_hmac":"hmac","ts":1700000000}']
	])('treats a cover photo receipt with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1
				? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
				: new Response('{"fbid":123,"meta_hmac":"hmac","ts":1700000000}', {
						status: 200,
						headers: { 'Content-Type': 'application/json' }
					})
		)

		const result = makeUpload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toEqual({ meta_hmac: 'hmac', fbid: '123', ts: 1700000000 })
		expect(requestedUrls).toHaveLength(2)
	})

	it('does not forward locator fields riding along with a cover photo receipt', async () => {
		serve(() =>
			Response.json({
				fbid: '123',
				meta_hmac: 'hmac',
				ts: 1700000000,
				url: 'https://example.com/media',
				direct_path: '/media',
				handle: 'handle',
				metadata_url: 'https://example.com/metadata',
				dash_manifest_url: 'https://example.com/manifest',
				thumbnail_info: {
					thumbnail_direct_path: '/thumb',
					thumbnail_sha256: Buffer.alloc(32, 1).toString('base64')
				}
			})
		)

		const result = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'biz-cover-photo'
		})

		expect(result).toEqual({ meta_hmac: 'hmac', fbid: '123', ts: 1700000000 })
	})

	it.each([
		'"auth\'=secret-token',
		'\'auth"=secret-token',
		'auth"=secret-token',
		"auth'=secret-token",
		'"cookie\'=sid=secret-token; b=x',
		'x-bearer secret-token',
		'auth-bearer secret-token',
		'x-basic secret-token',
		'Cookie:;secret-token',
		'Cookie: ; secret-token',
		'Authorization:,secret-token',
		'Authorization: &secret-token',
		'Bearer &secret-token',
		'"cookie":"first\nsecret-token"',
		'Cookie: "a\nsecret-token"',
		'{\\"auth\\":\\"secret-token\\"}',
		'{\\"auth\\" : \\"secret-token\\"}',
		'Cookie: a="first\nsecret-token"',
		'Authorization: Bearer "a\nsecret-token"',
		'Cookie:\t"a\nsecret-token"',
		'auth=\t"secret-token tail"',
		'Bearer & secret-token',
		'Bearer ; secret-token',
		'bearer\u0001cookie: secret-token',
		'token\u0001author\u0001ization: secret-token',
		'Bearer\tsecret-token',
		'Cookie\tsecret-token',
		'auth\tbearer secret-token',
		'x\tbearer secret-token',
		'auth\u0001bea\u0001rer secret-token',
		'auth\t: secret-token',
		'media-id\t= secret-token',
		'Cookie: a,"first\nsecret-token"',
		'bearer\tbearer secret-token',
		'bearer\u0001bea\u0001rer secret-token',
		'auth\u0001b\u0001earer secret-token',
		'auth=;secret-token',
		'auth=; secret-token',
		'Cookie: a"first\nsecret-token"'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a custom host with port 0', 'example.com:0'],
		['a custom host longer than a host name can be', `${'a'.repeat(321)}.example.com`]
	])('rejects %s before uploading', async (_name, hostname) => {
		serve(() => ok())

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com'),
			[{ hostname, maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('force-refreshes a broken cached connection only once before uploading', async () => {
		serve(() => ok())
		const refreshes: boolean[] = []

		const result = await makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'localhost') : conn('', 'one.example.com')
			},
			[{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com'])
	})

	it('drops string metadata and dash URLs that are not URLs', async () => {
		serve(() => ok({ metadata_url: 'not a url', dash_manifest_url: 'also not a url' }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(result.metadataUrl).toBeUndefined()
		expect(result.dashManifestUrl).toBeUndefined()
	})

	it('accepts a cover photo receipt at the fbid and ts bounds', async () => {
		serve(
			() =>
				new Response('{"fbid":18446744073709551615,"meta_hmac":"hmac","ts":4102444800}', {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
		)

		const result = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'biz-cover-photo'
		})

		expect(result).toEqual({ meta_hmac: 'hmac', fbid: '18446744073709551615', ts: 4102444800 })
	})

	it('falls back to the Boom status when a custom transport status is not numeric', async () => {
		serve(() => {
			throw new Boom('refused', { statusCode: 500, data: { status: '413 auth=secret-token' } })
		})

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.status).toBe(500)
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('survives an error whose name and code getters throw', async () => {
		const broken = new Error('refused')
		Object.defineProperty(broken, 'name', {
			get() {
				throw new Error('name getter')
			}
		})
		Object.defineProperty(broken, 'code', {
			get() {
				throw new Error('code getter')
			}
		})
		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
	})

	it('rejects an unknown media type before uploading', async () => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'bogus' as 'image'
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		'auth: Bearer secret-token',
		'token=Bearer secret-token',
		'auth: token secret-token',
		'auth%3asecret-token',
		'auth%20secret-token',
		'auth%09secret-token',
		'auth=%20secret-token',
		'auth%253asecret-token'
	])('redacts the nested or percent-separated credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a C1 control in direct_path', { url: 'https://example.com/media', direct_path: '/media\u0085x' }],
		['a C1 control in url', { url: 'https://example.com/media\u0085x', direct_path: '/media' }]
	])('treats a 200 with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json(body) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('drops a handle with a C1 control instead of forwarding it', async () => {
		serve(() => ok({ handle: 'handle\u0085x' }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(result.handle).toBeUndefined()
	})

	it('treats a cover photo receipt with a C1 control in meta_hmac as invalid', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1
				? Response.json({ fbid: '123', meta_hmac: 'hmac\u0085x', ts: 1700000000 })
				: Response.json({ fbid: '123', meta_hmac: 'hmac', ts: 1700000000 })
		)

		const result = makeUpload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toEqual({ meta_hmac: 'hmac', fbid: '123', ts: 1700000000 })
		expect(requestedUrls).toHaveLength(2)
	})

	it('keeps a valid error code when the cause getter throws', async () => {
		const broken = Object.assign(new Error('refused'), { code: 'EACCES' })
		Object.defineProperty(broken, 'cause', {
			get() {
				throw new Error('cause getter')
			}
		})
		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.code).toBe('EACCES')
		expect(error.data.code).toBe('EACCES')
		expect(requestedUrls).toHaveLength(1)
	})

	it('keeps a Boom status when the data getter throws', async () => {
		const broken = new Boom('too large', { statusCode: 413, data: { status: 413 } })
		Object.defineProperty(broken, 'data', {
			get() {
				throw new Error('data getter')
			}
		})
		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data).toMatchObject({ status: 413, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it('does not rethrow a terminal custom dispatcher error raw', async () => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				options.body?.resume()
				throw new Boom('refused auth=secret-token', {
					statusCode: 413,
					data: {
						status: 413,
						hostname: 'bad host auth=secret-token',
						reason: 'auth=secret-token',
						extra: 'secret-token'
					}
				})
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(1)
		expect(error.output.statusCode).toBe(413)
		expect(error.data).toEqual({
			status: 413,
			hostname: 'one.example.com',
			reason: 'auth=[redacted]'
		})
		expect(error.message).not.toContain('secret-token')
		expect(error.stack).not.toContain('secret-token')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('caps an async-iterable fetch body without a reader before consuming it whole', async () => {
		let yielded = 0
		let returned = false
		const body = {
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					yielded++
					return yielded <= 20
						? { done: false, value: new TextEncoder().encode('x'.repeat(2048)) }
						: { done: true, value: undefined }
				},
				return: async () => {
					returned = true
					return { done: true, value: undefined }
				}
			})
		}
		serve(
			() =>
				({
					status: 500,
					headers: new Headers(),
					body,
					text: async () => {
						throw new Error('text must not be called')
					}
				}) as unknown as Response
		)

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(yielded).toBeLessThanOrEqual(9)
		expect(returned).toBe(true)
	})

	it('refuses a declared fetch body over the cap without buffering it', async () => {
		let textCalls = 0
		let cancelled = false
		serve(
			() =>
				({
					status: 500,
					headers: new Headers({ 'content-length': '999999' }),
					body: {
						cancel: async () => {
							cancelled = true
						}
					},
					text: async () => {
						textCalls++
						return 'x'.repeat(999999)
					}
				}) as unknown as Response
		)

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(textCalls).toBe(0)
		expect(cancelled).toBe(true)
	})

	it('stops at once when the file stream fails with a local resource error', async () => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				const failure = Object.assign(new Error('too many open files'), { code: 'EMFILE' })
				const bodyFailed = new Promise(resolve => options.body?.once('error', resolve))
				options.body?.destroy(failure)
				await bodyFailed
				throw failure
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(1)
		expect(error.code).toBe('EMFILE')
		expect(error.data.code).toBe('EMFILE')
	})

	it.each([
		'auth: Bear\u0001er secret-token',
		'auth: cook\u0001ie secret-token',
		'token=Bear\u0001er secret-token',
		'auth: xauth secret-token',
		'auth: mytoken secret-token',
		'auth: cookie2 secret-token',
		'auth: Bearer;secret-token',
		'auth: Bearer,secret-token',
		'auth: Bearer & secret-token',
		'auth: Cookie; secret-token',
		'auth: Bearer Bearer Bearer Bearer secret-token'
	])('redacts the nested credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a dot-segment direct_path', { url: 'https://example.com/media', direct_path: '/a/..' }],
		['an encoded dot direct_path', { url: 'https://example.com/media', direct_path: '/%2e%2e' }],
		['a root url', { url: 'https://example.com', direct_path: '/media' }],
		['a root url with a query', { url: 'https://example.com/?x=1', direct_path: '/media' }],
		['a userinfo url', { url: 'https://user:pass@example.com/media', direct_path: '/media' }],
		['a backslash url', { url: 'https:\\\\evil.example\\media', direct_path: '/media' }],
		['a port zero url', { url: 'https://example.com:0/media', direct_path: '/media' }]
	])('treats a 200 with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? Response.json(body) : ok()))

		const result = upload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('drops root and userinfo metadata urls instead of forwarding them', async () => {
		serve(() => ok({ metadata_url: 'https://example.com', dash_manifest_url: 'https://user@example.com/manifest' }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(result.metadataUrl).toBeUndefined()
		expect(result.dashManifestUrl).toBeUndefined()
	})

	it('classifies the exported locator guards directly', () => {
		for (const value of ['/', '/?x', '/#x', '/..', '/.', '/%2e%2e', '/a/..', '//evil.example/x', '/a b']) {
			expect(isUsableUploadDirectPath(value)).toBe(false)
			expect(() => getUrlFromDirectPath(value)).toThrow('Invalid media directPath')
		}

		expect(isUsableUploadDirectPath('/v/t62/media')).toBe(true)
		for (const value of [
			'ftp://example.com/media',
			'https://example.com',
			'https://user@example.com/media',
			'https://example.com:0/media',
			'https:\\\\example.com\\media'
		]) {
			expect(isUsableUploadUrl(value)).toBe(false)
		}

		expect(isUsableUploadUrl('https://example.com/media')).toBe(true)
	})

	it('keeps a terminal status when the supplementary status is invalid', async () => {
		serve(() => {
			throw new Boom('too large', { statusCode: 413, data: { status: '413' } })
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data.status).toBe(413)
		expect(requestedUrls).toHaveLength(1)
	})

	it('reports a sub-400 final status as 502 without an empty cause', async () => {
		serve(() => new Response(null, { status: 302 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(502)
		expect(error.data.status).toBe(302)
		expect(error.data.cause).toBe('Media upload failed with status 302')
	})

	it('survives a revoked proxy from the media connection refresh', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const { proxy, revoke } = Proxy.revocable({}, {})
		revoke()
		expect(uploadErrorName(proxy)).toBeUndefined()
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 401 }) : ok()))

		const result = upload(async force => {
			if (force) {
				throw proxy
			}

			return conn('auth', 'one.example.com', 'two.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('reports the redirect target failure, not the first leg stream failure', async () => {
		let calls = 0
		const origins: string[] = []
		let firstBody: Readable | undefined
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable; origin?: string }) => {
				calls++
				origins.push(options.origin ?? '')
				if (calls === 1) {
					firstBody = options.body
					const failed = new Promise(resolve => options.body?.once('error', resolve))
					options.body?.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
					await failed
					return {
						statusCode: 302,
						headers: { location: 'https://two.example.com/media' },
						body: Readable.from([''])
					}
				}

				// a late failure from the superseded leg must not mask this leg
				firstBody?.destroy(Object.assign(new Error('late reset'), { code: 'EMFILE' }))
				options.body?.resume()
				throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(2)
		expect(origins).toEqual(['https://one.example.com', 'https://two.example.com'])
		expect(error.data.code).toBe('ECONNREFUSED')
		expect(error.code).toBe('ECONNREFUSED')
	})

	it('follows a fetch redirect whose body has no cancel', async () => {
		serve((_url, call) =>
			call === 1
				? ({
						status: 302,
						headers: new Headers({ location: 'https://two.example.com/media' }),
						body: {}
					} as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(2)
	})

	it('keeps the fetch error body grace inside the total deadline', async () => {
		serve(
			() =>
				({
					status: 413,
					headers: new Headers(),
					body: {},
					text: () => new Promise<string>(() => {})
				}) as unknown as Response
		)
		const started = Date.now()

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 50
		}).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(Date.now() - started).toBeLessThan(500)
	})

	it('reads DataView chunks from an async-iterable fetch body', async () => {
		const bytes = new TextEncoder().encode(JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' }))
		const body = {
			[Symbol.asyncIterator]: async function* () {
				yield new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
			}
		}
		serve(
			() =>
				({
					status: 200,
					headers: new Headers(),
					body,
					text: async () => {
						throw new Error('text must not be called')
					}
				}) as unknown as Response
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
	})

	it('passes the upload timeout to a dispatcher, including turning it off', async () => {
		const seen: Array<{ headersTimeout?: number; bodyTimeout?: number }> = []
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable; headersTimeout?: number; bodyTimeout?: number }) => {
				seen.push(options)
				options.body?.resume()
				return {
					statusCode: 200,
					headers: {},
					body: Readable.from([JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' })])
				}
			}
		}
		const uploadWithDispatcher = makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})

		await uploadWithDispatcher(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 123 })
		await uploadWithDispatcher(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 0 })

		expect(seen.map(options => [options.headersTimeout, options.bodyTimeout])).toEqual([
			[123, 123],
			[0, 0]
		])
	})

	it('keeps the invalid-response fallback behind an untried custom host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let serverCalls = 0
		serve(url => {
			if (new URL(url).hostname === 'server.example.com') {
				serverCalls++
				return serverCalls === 1 ? Response.json({}) : ok()
			}

			return new Response('{}', { status: 500 })
		})
		const customUploadHosts = Array.from({ length: 32 }, (_, i) => ({
			hostname: `custom${i + 1}.example.com`,
			maxContentLengthBytes: 1024
		}))

		const result = makeUpload(
			async force => (force ? conn('fresh-auth') : conn('auth', 'server.example.com')),
			customUploadHosts
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		for (let attempt = 1; attempt < 34; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(34)
		expect(hostnames[32]).toBe('custom32.example.com')
		expect(hostnames[33]).toBe('server.example.com')
	})

	it('reads a custom hostname once', async () => {
		let reads = 0
		const host = {
			get hostname() {
				reads++
				return reads === 1 ? 'custom.example.com' : '127.0.0.1'
			},
			maxContentLengthBytes: 1024
		}
		serve(() => ok())

		const result = await makeUpload(async () => conn('auth', 'server.example.com'), [host])(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})

		expect(result.directPath).toBe('/media')
		expect(reads).toBe(1)
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom.example.com'])
	})

	it.each([
		'auth: & Bearer secret-token',
		'auth: ; Bearer secret-token',
		'auth: Bearer%3A secret-token',
		'auth: Bearer%253A secret-token',
		'auth: basic%3A secret-token',
		'auth: Bearer\u0001Bearer secret-token',
		'Cookie secret-token',
		'Authorization secret-token'
	])('redacts the nested credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it('retries after a 408 and stops after a generic 4xx', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 408 }) : ok()))

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)
		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)

		requestedUrls = []
		serve(() => new Response('{}', { status: 403 }))
		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		expect(error.output.statusCode).toBe(403)
		expect(requestedUrls).toHaveLength(1)
	})

	it.each([
		['zero fbid', { fbid: '0', meta_hmac: 'hmac', ts: 1700000000 }],
		['zero ts', { fbid: '123', meta_hmac: 'hmac', ts: 0 }],
		['leading-zero fbid', { fbid: '000123', meta_hmac: 'hmac', ts: 1700000000 }]
	])('treats a cover receipt with %s as invalid', async (_name, body) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1 ? Response.json(body) : Response.json({ fbid: '123', meta_hmac: 'hmac', ts: 1700000000 })
		)

		const result = makeUpload(async force =>
			force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toEqual({ meta_hmac: 'hmac', fbid: '123', ts: 1700000000 })
		expect(requestedUrls).toHaveLength(2)
	})

	it('drops credential headers on a cross-origin fetch redirect', async () => {
		const seen: Headers[] = []
		serve((_url, call, init) => {
			seen.push(new Headers(init?.headers))
			return call === 1
				? new Response(null, { status: 302, headers: { location: 'https://two.example.com/media' } })
				: ok()
		})

		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			options: { headers: { authorization: 'Bearer x', cookie: 'sid=1', 'x-keep': 'yes' } }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(seen[1]?.get('authorization')).toBeNull()
		expect(seen[1]?.get('cookie')).toBeNull()
		expect(seen[1]?.get('x-keep')).toBe('yes')
	})

	it('bounds a stalled dispatcher file stream with the idle watchdog', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					options.signal?.addEventListener('abort', () => reject(options.signal?.reason))
				})
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 50 }).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).toBe('Upload timeout')
	})

	it.each([
		['invalid then 401', 401],
		['401 then invalid', 0]
	])('keeps the pending fallback across an intervening refresh (%s)', async (_name, custom32Status) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let serverCalls = 0
		serve(url => {
			const hostname = new URL(url).hostname
			if (hostname === 'server.example.com') {
				serverCalls++
				if (serverCalls === 1) {
					return custom32Status === 401 ? Response.json({}) : new Response('{}', { status: 401 })
				}

				return ok()
			}

			if (hostname === 'custom32.example.com') {
				return custom32Status === 401 ? new Response('{}', { status: 401 }) : Response.json({})
			}

			return new Response('{}', { status: 500 })
		})
		const customUploadHosts = Array.from({ length: 32 }, (_, i) => ({
			hostname: `custom${i + 1}.example.com`,
			maxContentLengthBytes: 1024
		}))

		const result = makeUpload(
			async force => (force ? conn('fresh-auth') : conn('auth', 'server.example.com')),
			customUploadHosts
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		const attempts = custom32Status === 401 ? 35 : 34
		for (let attempt = 1; attempt < attempts; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(attempts)
		expect(hostnames[32]).toBe('custom32.example.com')
		expect(hostnames[attempts - 1]).toBe('server.example.com')
	})

	it('decides terminality from the snapshot, not a mutating code getter', async () => {
		let reads = 0
		const broken = new Error('refused')
		Object.defineProperty(broken, 'code', {
			get() {
				reads++
				return reads === 1 ? 'ENOENT' : 'ECONNREFUSED'
			}
		})
		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.code).toBe('ENOENT')
		expect(requestedUrls).toHaveLength(1)
	})

	it('reports an initial media connection failure sanitized', async () => {
		const error = await upload(async () => {
			throw new Error('refused auth=secret-token')
		}).catch(e => e)

		expect(error.message).not.toContain('secret-token')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it.each([
		'auth secret-token',
		'token secret-token',
		'auth_token secret-token',
		'media-id secret-token',
		'token\u0001auth secret-token',
		'auth\u0001auth secret-token'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['invalid then 401', 401],
		['401 then invalid', 0]
	])('keeps the pending fallback when a refresh re-offers a tried host (%s)', async (_name, custom32Status) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let serverCalls = 0
		serve(url => {
			const hostname = new URL(url).hostname
			if (hostname === 'server.example.com') {
				serverCalls++
				if (serverCalls === 1) {
					return custom32Status === 401 ? Response.json({}) : new Response('{}', { status: 401 })
				}

				return ok()
			}

			if (hostname === 'custom32.example.com') {
				return custom32Status === 401 ? new Response('{}', { status: 401 }) : Response.json({})
			}

			return new Response('{}', { status: 500 })
		})
		const customUploadHosts = Array.from({ length: 32 }, (_, i) => ({
			hostname: `custom${i + 1}.example.com`,
			maxContentLengthBytes: 1024
		}))
		let refreshes = 0

		const result = makeUpload(async force => {
			if (!force) {
				return conn('auth', 'server.example.com')
			}

			refreshes++
			return refreshes === 1 ? conn('fresh-auth') : conn('fresh-auth', 'server.example.com')
		}, customUploadHosts)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		const attempts = custom32Status === 401 ? 35 : 34
		for (let attempt = 1; attempt < attempts; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(attempts)
		expect(hostnames.slice(31)).toEqual(
			custom32Status === 401
				? ['server.example.com', 'custom32.example.com', 'custom32.example.com', 'server.example.com']
				: ['server.example.com', 'custom32.example.com', 'server.example.com']
		)
	})

	it('keeps a status beside a local code from a custom transport', async () => {
		serve(() => {
			throw Object.assign(new Boom('too large auth=secret-token', { statusCode: 413 }), { code: 'ENOENT' })
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data).toMatchObject({ status: 413, code: 'ENOENT', hostname: 'one.example.com' })
		expect(error.message).not.toContain('secret-token')
		expect(requestedUrls).toHaveLength(1)
	})

	it('sanitizes a Boom thrown while validating the agent', async () => {
		const agent = Object.defineProperty({}, 'dispatch', {
			get() {
				throw new Boom('bad agent auth=secret-token', { statusCode: 400 })
			}
		})

		serve(() => ok())
		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: agent as never
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(requestedUrls).toHaveLength(0)

		expect(error.message).not.toContain('secret-token')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('refuses an empty-userinfo upload url', () => {
		expect(isUsableUploadUrl('https://@example.com/media')).toBe(false)
		expect(isUsableUploadUrl('https://:@example.com/media')).toBe(false)
	})

	it('times out a fetch body that arrives after the deadline', async () => {
		serve(async () => {
			await new Promise(resolve => setTimeout(resolve, 70))
			return ok()
		})

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 30
		}).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).toBe('Upload timeout')
	})

	it.each([
		'auth\u0001y: secret-token',
		'bearer\u0001y secret-token',
		'media id secret-token',
		'media id: secret-token',
		'auth %3D secret-token',
		'auth%26secret-token',
		'auth%3Bsecret-token',
		'auth;secret-token',
		'auth,secret-token',
		'auth&secret-token',
		'auth: Digest secret-token'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([301, 303, 307, 308])('follows a %s redirect with a re-POST', async status => {
		const bodies: string[] = []
		serve(async (_url, call, init) => {
			bodies.push(await new Response(init?.body as BodyInit).text())
			return call === 1 ? new Response(null, { status, headers: { Location: 'https://two.example.com/upload' } }) : ok()
		})

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({
			directPath: '/media'
		})
		expect(bodies).toEqual(['upload content', 'upload content'])
	})

	it('does not follow a 300 with a Location', async () => {
		serve(() => new Response(null, { status: 300, headers: { Location: 'https://two.example.com/upload' } }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data).toEqual({ status: 300, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
	})

	it('keeps a status whose isBoom getter mutates', async () => {
		let reads = 0
		const broken = new Boom('too large auth=secret-token', { statusCode: 413 })
		Object.defineProperty(broken, 'isBoom', {
			get() {
				reads++
				return reads === 1
			}
		})
		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data.status).toBe(413)
		expect(requestedUrls).toHaveLength(1)
	})

	it('rejects a custom host whose hostname getter throws', async () => {
		serve(() => ok())
		const host = Object.defineProperty({}, 'hostname', {
			get() {
				throw new Boom('bad host auth=secret-token', { statusCode: 400 })
			}
		})

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [host as never])(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		['invalid headers', { options: { headers: { 'bad header': 'x' } } }, 'abc'],
		['a non-string fileEncSha256B64', {}, 123]
	])('stops at once on %s', async (_name, extra, sha) => {
		serve(() => ok())

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com', 'two.example.com'),
			[],
			[],
			extra as Partial<SocketConfig>
		)(tempFilePath, { fileEncSha256B64: sha as never, mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('stops at once on a non-file path', async () => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'))(os.tmpdir(), {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('reaches a host past the cap after a 401 refresh', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const hostnames = Array.from({ length: 33 }, (_, i) => `s${i + 1}.example.com`)
		serve(url => {
			const hostname = new URL(url).hostname
			if (hostname === 's33.example.com') {
				return ok()
			}

			return new Response('{}', { status: hostname === 's32.example.com' ? 401 : 500 })
		})

		const result = upload(async force => (force ? conn('fresh-auth', ...hostnames) : conn('auth', ...hostnames)))
		for (let attempt = 1; attempt < 34; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const attempted = requestedUrls.map(url => new URL(url).hostname)
		expect(attempted).toHaveLength(34)
		expect(attempted.slice(31)).toEqual(['s32.example.com', 's32.example.com', 's33.example.com'])
	})

	it('resets the dispatcher watchdog on file progress', async () => {
		const bigFile = path.join(os.tmpdir(), `test-upload-progress-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFile, Buffer.alloc(1024 * 1024, 1))
		try {
			let chunks = 0
			let bytes = 0
			let aborted = false
			const started = Date.now()
			const dispatcher = {
				dispatch: () => {},
				request: async (options: { body?: Readable; signal?: AbortSignal }) => {
					options.signal?.addEventListener('abort', () => {
						aborted = true
					})
					for await (const chunk of options.body ?? []) {
						bytes += (chunk as Buffer).length
						chunks++
						await new Promise(resolve => setTimeout(resolve, 30))
					}

					return {
						statusCode: 200,
						headers: {},
						body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
					}
				}
			}

			const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
				fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
			})(bigFile, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 100 })

			expect(result.directPath).toBe('/media')
			expect(chunks).toBeGreaterThan(3)
			expect(bytes).toBe(1024 * 1024)
			expect(Date.now() - started).toBeGreaterThan(100)
			expect(aborted).toBe(false)
		} finally {
			await fs.promises.unlink(bigFile).catch(() => {})
		}
	})

	it.each([
		'auth: Digest %3B secret-token',
		'auth: %3B secret-token',
		'auth\u0001y: Bearer secret-token',
		'auth\u0001y;secret-token',
		'auth\u0001y : secret-token',
		'auth: media id secret-token',
		'"media id" secret-token',
		'media%20id secret-token',
		'x-media id secret-token',
		'media id-x secret-token',
		'auth: ; ; secret-token',
		'auth: = secret-token',
		'auth: : secret-token'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a control character in a header value', { 'x-a': 'a\u0001b' }],
		['an expect header', { expect: '100-continue' }],
		['a transfer-encoding header', { 'transfer-encoding': 'chunked' }],
		['a host header', { host: 'evil.example.com' }],
		['a keep-alive header', { 'keep-alive': 'timeout=5' }],
		['an upgrade header', { upgrade: 'websocket' }],
		['a trailer header', { trailer: 'x-checksum' }]
	])('stops at once on %s', async (_name, headers) => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			options: { headers }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('refuses root-equivalent upload urls and encoded direct paths', () => {
		for (const url of [
			'https://example.com//',
			'https://example.com/%2f',
			'https://example.com/%2f.',
			'https://example.com/%2f..',
			'https://example.com/%2f%2e',
			'https://example.com/%2f%2e%2e',
			'https://example.com/.%2f',
			'https://example.com/%2e%2f',
			'https://example.com/%5c',
			'https://example.com/%5c.',
			'https://example.com/a%5cb',
			'https://example.com/a%00b',
			'https:example.com/media',
			'https:/example.com/media',
			'https:///example.com/media',
			'https:@example.com/media'
		]) {
			expect(isUsableUploadUrl(url)).toBe(false)
		}

		expect(isUsableUploadUrl('https://example.com/media')).toBe(true)
		expect(isUsableUploadDirectPath('/a%2fb')).toBe(false)
		expect(isUsableUploadDirectPath('/a%5cb')).toBe(false)
		expect(isUsableUploadDirectPath('/a%00b')).toBe(false)
		expect(isUsableUploadDirectPath('/..;/x')).toBe(false)
		expect(isUsableUploadDirectPath('/.;/x')).toBe(false)
	})

	it('skips a 3fff documentation host but not its neighbours', async () => {
		serve(() => ok())

		const result = upload(async () => conn('auth', '[3fff::1]', '[3fff:1000::1]'))

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(1)
		expect(new URL(requestedUrls[0]!).hostname).toBe('[3fff:1000::1]')
	})

	it.each([
		'auth: %3D secret-token',
		'auth: %3A secret-token',
		'auth: %253D secret-token',
		'auth:; %3D secret-token',
		'auth: %3B %3D secret-token',
		'auth\u0001y: %3B secret-token',
		'auth\u0001y: %26 secret-token',
		'auth\u0001y %3B secret-token',
		'auth: "media id" secret-token',
		"auth: 'media id' secret-token",
		'auth: bear\u0001er\u0001y secret-token',
		'xbearer secret-token',
		'bearer2 secret-token',
		'auth: xbasic secret-token',
		'auth: xdigest secret-token',
		'media\u0001 id secret-token'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['dropped', false, 35],
		['preserved', true, 36]
	])('keeps the invalid-response fallback behind a %s pending fallback', async (_name, preserved, attempts) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const calls = new Map<string, number>()
		serve(url => {
			const hostname = new URL(url).hostname
			const call = (calls.get(hostname) ?? 0) + 1
			calls.set(hostname, call)
			if (hostname === 'server.example.com') {
				return call === 1 ? new Response('{}', { status: 401 }) : new Response('{}', { status: 500 })
			}

			if (hostname === 'custom32.example.com') {
				return call === 1 ? Response.json({}) : ok()
			}

			return new Response('{}', { status: 500 })
		})
		const customUploadHosts = Array.from({ length: 32 }, (_, i) => ({
			hostname: `custom${i + 1}.example.com`,
			maxContentLengthBytes: 1024
		}))
		let refreshes = 0

		const result = makeUpload(async force => {
			if (!force) {
				return conn('auth', 'server.example.com')
			}

			refreshes++
			return refreshes === 1
				? conn('fresh-auth')
				: preserved
					? conn('fresh-auth', 't.example.com', 'server.example.com')
					: conn('fresh-auth', 't.example.com')
		}, customUploadHosts)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		for (let attempt = 1; attempt < attempts; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(attempts)
		expect(hostnames.slice(31)).toEqual(
			preserved
				? ['server.example.com', 'custom32.example.com', 't.example.com', 'server.example.com', 'custom32.example.com']
				: ['server.example.com', 'custom32.example.com', 't.example.com', 'custom32.example.com']
		)
	})

	it.each([
		['a string chunk', (json: string) => json],
		['a DataView chunk', (json: string) => new DataView(new TextEncoder().encode(json).buffer)],
		['an ArrayBuffer chunk', (json: string) => new TextEncoder().encode(json).buffer]
	])('caps an oversized fetch reader body in %s', async (_name, chunkOf) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const json = `{"url":"https://example.com/media","direct_path":"/media","pad":"${'x'.repeat(2 * 1024 * 1024)}"}`
		serve(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(chunkOf(json))
							controller.close()
						}
					})
				)
		)

		const result = upload(async () => conn('auth', 'one.example.com'))
		const errorPromise = result.catch(e => e)
		await advanceUploadTimers(1000)
		const error = await errorPromise

		expect(error.output.statusCode).toBe(502)
		expect(requestedUrls).toHaveLength(2)
	})

	it('accepts an ArrayBuffer fetch reader chunk under the cap', async () => {
		serve(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode('{"url":"https://example.com/media","direct_path":"/media"}').buffer
							)
							controller.close()
						}
					})
				)
		)

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({
			directPath: '/media'
		})
	})

	it('caps an oversized dispatcher body in a string chunk', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let calls = 0
		const json = `{"url":"https://example.com/media","direct_path":"/media","pad":"${'x'.repeat(2 * 1024 * 1024)}"}`
		const dispatcher = {
			dispatch: () => {},
			request: async () => {
				calls++
				return { statusCode: 200, headers: {}, body: Readable.from([json]) }
			}
		}

		const result = makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		const errorPromise = result.catch(e => e)
		await advanceUploadTimers(1000)
		const error = await errorPromise

		expect(error.output.statusCode).toBe(502)
		expect(calls).toBe(2)
	})

	it.each(['getReader', 'asyncIterator', 'headers'])(
		'cancels the fetch body and refreshes when %s access throws on a 200',
		async kind => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			const refreshes: boolean[] = []
			let cancels = 0
			const body: Record<string, unknown> = {
				cancel: async () => {
					cancels++
				}
			}
			if (kind === 'getReader') {
				Object.defineProperty(body, 'getReader', {
					get() {
						throw new Error('broken getReader')
					}
				})
			} else if (kind === 'asyncIterator') {
				Object.defineProperty(body, Symbol.asyncIterator, {
					get() {
						throw new Error('broken asyncIterator')
					}
				})
			}

			const response: Record<string, unknown> = { status: 200, body }
			if (kind === 'headers') {
				Object.defineProperty(response, 'headers', {
					get() {
						throw new Error('broken headers')
					}
				})
			} else {
				response.headers = { get: () => null }
			}

			serve(() => response as unknown as Response)

			const result = upload(async force => {
				refreshes.push(force)
				return conn('auth', 'one.example.com')
			}).catch(e => e)
			await advanceUploadTimers(1000)
			const error = await result

			// a malformed 200 shape is an invalid response: the media
			// connection refreshes once and the host is retried as the
			// fallback, instead of the next host getting the stale auth
			expect(error.message).toBe('Media upload failed on all hosts')
			expect(error.data.status).toBe(502)
			expect(refreshes).toEqual([false, true])
			expect(cancels).toBe(2)
			expect(requestedUrls).toHaveLength(2)
		}
	)

	it('follows a redirect whose empty userinfo URL parsing normalizes away', async () => {
		serve((_url, call) =>
			call === 1 ? new Response(null, { status: 302, headers: { Location: 'https://@two.example.com/upload' } }) : ok()
		)

		await expect(upload(async () => conn('auth', 'one.example.com'))).resolves.toMatchObject({
			directPath: '/media'
		})
		expect(requestedUrls).toHaveLength(2)
		expect(new URL(requestedUrls[1]!).hostname).toBe('two.example.com')
		expect(requestedUrls[1]).not.toContain('@')
	})

	it('sanitizes a secret-bearing error name', () => {
		const error = Object.assign(new Error('refused'), { name: 'auth=secret-token' })

		expect(uploadErrorName(error)).not.toContain('secret-token')
		expect(uploadErrorName(new Error('refused'))).toBe('Error')
	})

	it('resolves undefined for an oversized Node success body', async () => {
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(`{"url":"https://example.com/media","direct_path":"/media","pad":"${'x'.repeat(2 * 1024 * 1024)}"}`)
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			await expect(
				uploadWithNodeHttp({
					url: `http://127.0.0.1:${port}/upload`,
					filePath: tempFilePath,
					headers: { 'Content-Type': 'application/octet-stream' }
				})
			).resolves.toBeUndefined()
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it.each([
		'med\u0001ia id secret-token',
		'media i\u0001d secret-token',
		'"med\u0001ia id" secret-token',
		'x-media i\u0001d secret-token',
		'media %20 id secret-token',
		'media%20 id secret-token',
		'media%20\u0001id secret-token',
		'media %2520 id secret-token',
		'auth: "" secret-token',
		"auth: '' secret-token",
		'auth: Bearer "" secret-token',
		'auth: "%3D" secret-token',
		'auth: media "" id secret-token',
		'auth\u0001y: "" secret-token'
	])('redacts the credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it('refuses composed dot-segment locators', () => {
		for (const url of [
			'https://example.com/a/..;x',
			'https://example.com/a/%2f..',
			'https://example.com/x%2f..',
			'https://example.com/..%3bx',
			'https://example.com/.%3b',
			'https://example.com/media?x=%5c',
			'https://example.com/media?x=%00',
			'https://example.com/media#%00'
		]) {
			expect(isUsableUploadUrl(url)).toBe(false)
		}

		for (const directPath of ['/..%3bx', '/.%3b', '/a/..%3bx', '/;x', '/;..', '/a/;..', '/..%3f/x']) {
			expect(isUsableUploadDirectPath(directPath)).toBe(false)
		}

		expect(isUsableUploadUrl('https://example.com/a/b;param')).toBe(true)
		expect(isUsableUploadDirectPath('/a/b;param')).toBe(true)
	})

	it('keeps a custom 401 host as fallback when the refresh offers no server host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const calls = new Map<string, number>()
		serve(url => {
			const hostname = new URL(url).hostname
			const call = (calls.get(hostname) ?? 0) + 1
			calls.set(hostname, call)
			if (hostname === 'custom1.example.com') {
				return call === 1 ? new Response('{}', { status: 401 }) : new Response('{}', { status: 500 })
			}

			return ok()
		})
		const customUploadHosts = ['custom1.example.com', 'custom2.example.com'].map(hostname => ({
			hostname,
			maxContentLengthBytes: 1024
		}))

		const result = makeUpload(
			async force => (force ? conn('fresh-auth') : conn('auth', 'server.example.com')),
			customUploadHosts
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['custom1.example.com', 'custom2.example.com'])
	})

	it.each([
		['a connection header', { connection: 'upgrade' }],
		['an empty connection header', { connection: '' }],
		['a non-ASCII header value', { 'x-a': 'café' }]
	])('stops at once on %s', async (_name, headers) => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			options: { headers }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		['a trailer header', { trailer: 'x-checksum' }],
		['a connection header', { connection: 'upgrade' }],
		['a host header', { host: 'evil.example.com' }],
		['a non-ASCII header value', { 'x-a': 'café' }]
	])('refuses %s for a direct Node upload', async (_name, headers) => {
		const error = await uploadWithNodeHttp({
			url: 'http://127.0.0.1:1/upload',
			filePath: tempFilePath,
			headers
		}).catch(e => e)

		expect(error instanceof Boom).toBe(true)
		expect(error.output.statusCode).toBe(400)
	})

	it.each(['throwing', 'mutating'])('keeps a 413 whose isBoom getter is %s', async kind => {
		const broken = new Boom('too large auth=secret-token', { statusCode: 413 })
		if (kind === 'throwing') {
			Object.defineProperty(broken, 'isBoom', {
				get() {
					throw new Error('broken isBoom')
				}
			})
		} else {
			Object.defineProperty(broken, 'isBoom', { get: () => false })
		}

		serve(() => {
			throw broken
		})

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data.status).toBe(413)
		expect(requestedUrls).toHaveLength(1)
	})

	it.each(['reader', 'iterator'])('cancels a malformed %s result body and refreshes', async kind => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let cancels = 0
		const body =
			kind === 'reader'
				? {
						getReader: () => ({
							read: async () => null,
							cancel: async () => {
								cancels++
							},
							releaseLock: () => {}
						}),
						cancel: async () => {
							cancels++
						}
					}
				: {
						[Symbol.asyncIterator]: () => ({
							next: async () => null,
							return: async () => {
								cancels++
								return { done: true, value: undefined }
							}
						}),
						cancel: async () => {
							cancels++
						}
					}
		serve(() => ({ status: 200, headers: { get: () => null }, body }) as unknown as Response)

		const result = upload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com')
		}).catch(e => e)
		await advanceUploadTimers(1000)
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.status).toBe(502)
		expect(refreshes).toEqual([false, true])
		expect(cancels).toBeGreaterThan(0)
		expect(requestedUrls).toHaveLength(2)
	})

	it('caps a body arriving in many small string chunks', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async () => ({
				statusCode: 500,
				headers: {},
				body: Readable.from(Array.from({ length: 20_000 }, () => 'x'))
			})
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(500)
		expect(error.data.reason.length).toBeLessThanOrEqual(200)
	})

	it.each([
		'auth: ; "" secret-token',
		'Bearer & "" secret-token',
		'auth: "" ; "" secret-token',
		'media id ; "" secret-token',
		'auth: "\t" secret-token',
		'auth: "\u0001" secret-token',
		'auth: Bearer "\t" secret-token',
		'auth: "%20" secret-token',
		'auth: "%09" secret-token',
		'auth: " %3D " secret-token',
		'media "%3D" id secret-token',
		'media ; id secret-token',
		'media = id secret-token',
		'media%3Did secret-token',
		'auth\u0001y: media%3A secret-token'
	])('redacts the composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret-token')
	})

	it('redacts a long empty-quoted credential value', async () => {
		serve(() => Response.json({ error: `refused auth: "${' '.repeat(40)}" secret-token` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
	})

	it.each([
		['a TE header', { te: 'trailers' }],
		['a proxy-connection header', { 'proxy-connection': 'keep-alive' }],
		['a CRLF header value', { 'x-a': 'a\r\nx-injected: 1' }],
		['an array header value with CRLF', { 'x-a': ['a\nb'] }]
	])('stops at once on %s', async (_name, headers) => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			options: { headers }
		} as Partial<SocketConfig>)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		['a bad header name', { 'bad header': 'x' }],
		['a CRLF header value', { 'x-a': 'a\r\nx-injected: secret-token' }],
		['an undefined header value', { 'x-a': undefined }]
	])('refuses %s for a direct Node upload', async (_name, headers) => {
		const error = await uploadWithNodeHttp({
			url: 'http://127.0.0.1:1/upload',
			filePath: tempFilePath,
			headers: headers as Record<string, string>
		}).catch(e => e)

		expect(error instanceof Boom).toBe(true)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it.each([600, 999])('keeps a %s status in the final error', async status => {
		serve(() => new Response('{}', { status: 500 }))

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: {
				dispatch: () => {},
				request: async () => ({ statusCode: status, headers: {}, body: Readable.from(['{}']) })
			} as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(status)
	})

	it('does not report a credential-shaped hostname', async () => {
		serve(() => {
			throw new Boom('refused', {
				statusCode: 413,
				data: { status: 413, hostname: 'auth=secret-token.example.com' }
			})
		})

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.hostname).toBe('one.example.com')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('rejects a credential-shaped custom host', async () => {
		serve(() => ok())

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com'),
			[{ hostname: 'auth=secret-token.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each(['reader', 'iterator', 'text'])('cancels a %s body resolving undefined', async kind => {
		let cancels = 0
		const body =
			kind === 'reader'
				? {
						getReader: () => ({
							read: async () => undefined,
							cancel: async () => {
								cancels++
							},
							releaseLock: () => {}
						}),
						cancel: async () => {
							cancels++
						}
					}
				: kind === 'iterator'
					? {
							[Symbol.asyncIterator]: () => ({
								next: async () => undefined,
								return: async () => {
									cancels++
									return { done: true, value: undefined }
								}
							}),
							cancel: async () => {
								cancels++
							}
						}
					: {
							cancel: async () => {
								cancels++
							}
						}
		serve(
			() =>
				({
					status: 200,
					headers: { get: () => null },
					body,
					text: async () => undefined
				}) as unknown as Response
		)

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).not.toContain('Upload timeout')
		expect(cancels).toBeGreaterThan(0)
	})

	it('bounds a body of empty chunks by the deadline', async () => {
		serve(
			() =>
				({
					status: 200,
					headers: { get: () => null },
					body: {
						getReader: () => ({
							read: async () => ({ done: false, value: new Uint8Array(0) }),
							cancel: async () => {},
							releaseLock: () => {}
						}),
						cancel: async () => {}
					}
				}) as unknown as Response
		)

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 200
		}).catch(e => e)

		expect(Date.now() - started).toBeLessThan(5000)
		expect(error.data.cause).toContain('Upload timeout')
	})

	it('bounds a signal-ignoring dispatcher by the watchdog', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async () => {
				await new Promise(resolve => setTimeout(resolve, 2000))
				return { statusCode: 200, headers: {}, body: Readable.from(['{}']) }
			}
		}

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 120 }).catch(e => e)

		expect(Date.now() - started).toBeLessThan(1500)
		expect(error.data.cause).toContain('Upload timeout')
	})

	it('survives a throwing logger while retrying', async () => {
		let calls = 0
		serve(() => (++calls === 1 ? new Response('{}', { status: 500 }) : ok()))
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

		const result = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			logger: logger
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(calls).toBe(2)
	})

	it('drops a Cf-only handle and cover meta_hmac', async () => {
		serve(() => Response.json({ url: 'https://example.com/media', direct_path: '/media', handle: '\u200b' }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.handle).toBeUndefined()
	})
	it.each([
		'auth: "\n" secret-token',
		'auth: " \n " secret-token',
		'auth: "\r" secret-token',
		"auth: '\n' secret-token",
		'auth: \\"" secret-token',
		"auth: \\'' secret-token",
		'auth: \\"\\" secret-token',
		'media \\"" id secret-token',
		'media "\n" id secret-token',
		'auth: Bearer \\"" secret-token',
		'auth: ; \\"" secret-token',
		'auth\u0001y: \\"" secret-token'
	])('redacts the line-break or escaped empty-quoted credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
	})

	it('reserves a server slot for a server host a custom host also names', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => (new URL(url).hostname === 'server.example.com' ? ok() : new Response('{}', { status: 500 })))
		const customUploadHosts = [
			...Array.from({ length: 32 }, (_, i) => ({
				hostname: `a${i + 1}.example.com`,
				maxContentLengthBytes: 1024
			})),
			{ hostname: 'server.example.com', maxContentLengthBytes: 1024 }
		]

		const result = makeUpload(async () => conn('auth', 'server.example.com'), customUploadHosts)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})
		for (let attempt = 1; attempt < 32; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(32)
		expect(hostnames[30]).toBe('a31.example.com')
		expect(hostnames[31]).toBe('server.example.com')
		expect(hostnames).not.toContain('a32.example.com')
	})

	it('reserves all eight server slots when the server hosts are also custom hosts', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => (new URL(url).hostname === 'server8.example.com' ? ok() : new Response('{}', { status: 500 })))
		const customUploadHosts = [
			...Array.from({ length: 32 }, (_, i) => ({
				hostname: `custom${i + 1}.example.com`,
				maxContentLengthBytes: 1024
			})),
			...Array.from({ length: 8 }, (_, i) => ({
				hostname: `server${i + 1}.example.com`,
				maxContentLengthBytes: 1024
			}))
		]

		const result = makeUpload(
			async () => conn('auth', ...Array.from({ length: 8 }, (_, i) => `server${i + 1}.example.com`)),
			customUploadHosts
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		for (let attempt = 1; attempt < 32; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		const hostnames = requestedUrls.map(url => new URL(url).hostname)
		expect(hostnames).toHaveLength(32)
		expect(hostnames.slice(24)).toEqual(Array.from({ length: 8 }, (_, i) => `server${i + 1}.example.com`))
		expect(hostnames).not.toContain('custom25.example.com')
	})

	it.each([Number.NaN, undefined, '200', 200.5, 1000, Number.POSITIVE_INFINITY, -200, 0, 98])(
		'treats a malformed fetch status %s as an invalid response, not success',
		async status => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			let calls = 0
			serve(() =>
				++calls === 1
					? ({
							status,
							headers: { get: () => null },
							body: { cancel: async () => {} }
						} as unknown as Response)
					: ok()
			)

			const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(requestedUrls).toHaveLength(2)
		}
	)

	it.each([Number.NaN, undefined, '200', 200.5, 1000])(
		'treats a malformed dispatcher status %s as an invalid response, not success',
		async statusCode => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			let calls = 0
			const dispatcher = {
				dispatch: () => {},
				request: async () =>
					++calls === 1
						? {
								statusCode,
								headers: {},
								body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
							}
						: {
								statusCode: 200,
								headers: {},
								body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
							}
			}

			const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
				fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
			})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(calls).toBe(2)
		}
	)

	it.each([204, 205])('refreshes once on a fetch %s answer instead of failing over with stale auth', async status => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status,
						headers: { get: () => null },
						body: {
							getReader: () => ({
								read: async () => ({
									done: false,
									value: new TextEncoder().encode('{"url":"https://example.com/media","direct_path":"/media"}')
								}),
								cancel: async () => {},
								releaseLock: () => {}
							}),
							cancel: async () => {}
						}
					} as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('bounds a fetch reader that ignores cancel by the deadline', async () => {
		serve(
			() =>
				({
					status: 200,
					headers: { get: () => null },
					body: {
						getReader: () => ({
							read: () => new Promise(() => {}),
							cancel: async () => {},
							releaseLock: () => {}
						}),
						cancel: async () => {}
					}
				}) as unknown as Response
		)

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 200
		}).catch(e => e)

		expect(Date.now() - started).toBeLessThan(1500)
		expect(error.data.cause).toContain('Upload timeout')
	})

	it('keeps a 413 whose error body reader ignores cancel', async () => {
		serve(
			() =>
				({
					status: 413,
					headers: { get: () => null },
					body: {
						getReader: () => ({
							read: () => new Promise(() => {}),
							cancel: async () => {},
							releaseLock: () => {}
						}),
						cancel: async () => {}
					}
				}) as unknown as Response
		)

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 200
		}).catch(e => e)

		expect(Date.now() - started).toBeLessThan(1500)
		expect(error.output.statusCode).toBe(413)
		expect(error.data.status).toBe(413)
	})

	it('bounds a fetch that ignores its abort signal by the deadline', async () => {
		serve(async () => {
			await new Promise(resolve => setTimeout(resolve, 2000))
			return ok()
		})

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 100
		}).catch(e => e)

		expect(Date.now() - started).toBeLessThan(1500)
		expect(error.data.cause).toContain('Upload timeout')
	})

	it('does not await a hostile readable iterator return at the cap', async () => {
		const body = {
			on: () => {},
			destroy: () => {
				throw new Error('destroy boom')
			},
			resume: () => {},
			[Symbol.asyncIterator]: () => ({
				next: async () => ({ done: false, value: Buffer.alloc(2 * 1024 * 1024) }),
				return: () => new Promise(() => {})
			})
		}
		const dispatcher = {
			dispatch: () => {},
			request: async () => ({ statusCode: 200, headers: {}, body })
		}

		const started = Date.now()
		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 200 }).catch(e => e)

		expect(Date.now() - started).toBeLessThan(1500)
		expect(error.message).toBe('Media upload failed on all hosts')
	})

	it('falls back to the body cancel when a response cancel rejects', async () => {
		let bodyCancels = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 302,
						headers: { get: (name: string) => (name === 'location' ? 'https://two.example.com/media' : null) },
						cancel: async () => {
							throw new Error('cancel boom')
						},
						body: {
							cancel: async () => {
								bodyCancels++
							}
						}
					} as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(bodyCancels).toBe(1)
	})

	it('falls back to a reader cancel when no body cancel exists', async () => {
		let readerCancels = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 302,
						headers: { get: (name: string) => (name === 'location' ? 'https://two.example.com/media' : null) },
						cancel: async () => {
							throw new Error('cancel boom')
						},
						body: {
							getReader: () => ({
								cancel: async () => {
									readerCancels++
								},
								releaseLock: () => {}
							})
						}
					} as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(readerCancels).toBe(1)
	})

	it('does not report a credential-shaped hostname from a direct Node failure', async () => {
		const tooMany = await uploadWithNodeHttp(
			{ url: 'http://auth=secret-token.example.com/upload', filePath: tempFilePath, headers: {} },
			6
		).catch(e => e)
		expect(tooMany.data.hostname).toBeUndefined()
		expect(JSON.stringify(tooMany.data)).not.toContain('secret-token')

		const invalid = await uploadWithNodeHttp({
			url: 'ftp://auth=secret-token.example.com/upload',
			filePath: tempFilePath,
			headers: {}
		}).catch(e => e)
		expect(invalid.data.hostname).toBeUndefined()
		expect(JSON.stringify(invalid.data)).not.toContain('secret-token')
	})

	it('reads direct Node headers once and does not rethrow a getter Boom', async () => {
		let reads = 0
		const headers = Object.defineProperty({}, 'x-a', {
			enumerable: true,
			get: () => (++reads === 1 ? 'ok' : 'a\r\nx-injected: secret-token')
		})
		let seenHeader: string | string[] | undefined
		const server = http.createServer((req, res) => {
			seenHeader = req.headers['x-a']
			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end('{"url":"https://example.com/media","direct_path":"/media"}')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			const result = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: headers
			})
			expect(result?.direct_path).toBe('/media')
			expect(seenHeader).toBe('ok')
			expect(reads).toBe(1)
		} finally {
			server.closeAllConnections()
			await new Promise<void>(resolve => server.close(() => resolve()))
		}

		const throwing = Object.defineProperty({}, 'x-a', {
			enumerable: true,
			get: () => {
				throw new Boom('auth=secret-token', { statusCode: 400, data: { hostname: 'auth=secret-token.example.com' } })
			}
		})
		const error = await uploadWithNodeHttp({
			url: 'http://127.0.0.1:1/upload',
			filePath: tempFilePath,
			headers: throwing
		}).catch(e => e)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('swallows an async logger rejection and keeps its level and child bindings', async () => {
		const seen: unknown[] = []
		const logger = {
			level: 'warn',
			child: (bindings: Record<string, unknown>) => ({
				...logger,
				warn: (obj: unknown, msg?: string) => seen.push([bindings, obj, msg])
			}),
			trace: async () => {
				throw new Error('logger boom')
			},
			debug: async () => {
				throw new Error('logger boom')
			},
			info: async () => {
				throw new Error('logger boom')
			},
			warn: async () => {
				throw new Error('logger boom')
			},
			error: async () => {
				throw new Error('logger boom')
			}
		}
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			const safe = safeUploadLogger(logger)!
			expect(safe.level).toBe('warn')
			safe.warn({ a: 1 }, 'boom')
			safe.child({ msgId: 'x' }).warn({ b: 2 }, 'child')
			await new Promise(resolve => setTimeout(resolve, 50))
			expect(unhandled).toHaveLength(0)
			expect(seen).toEqual([[{ msgId: 'x' }, { b: 2 }, 'child']])
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}
	})

	it('rejects a cover receipt with a Cf-only meta_hmac and lets the next host answer', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let calls = 0
		serve(() =>
			++calls === 1
				? Response.json({ fbid: '123', meta_hmac: '\u200b', ts: 1700000000 })
				: Response.json({ fbid: '456', meta_hmac: 'hmac-token', ts: 1700000000 })
		)

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'biz-cover-photo'
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ fbid: '456' })
		expect(requestedUrls).toHaveLength(2)
	})

	it.each([
		'auth: "\\n" secret-token',
		'auth: "\\r" secret-token',
		'auth: "\\t" secret-token',
		"auth: '\\n' secret-token",
		'auth"" secret-token',
		"auth'' secret-token",
		'Bearer"" secret-token',
		'Cookie"" secret-token',
		'auth""secret-token',
		'media"" id secret-token',
		'auth: Bearer"" secret-token',
		'auth\u00a0secret-token',
		'Bearer\u00a0secret-token',
		'au\u200bth=secret-token',
		'auth\u200bsecret-token',
		'auth\ufeffsecret-token'
	])('redacts the glued or unicode-spaced credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
	})

	it('sanitizes a long delimiter run without backtracking', async () => {
		serve(() => Response.json({ error: `auth\u0001y ${';'.repeat(4000)}x` }, { status: 413 }))

		const started = Date.now()
		for (let i = 0; i < 30; i++) {
			await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		}

		expect(Date.now() - started).toBeLessThan(600)
	})

	it.each([
		'ip6-localhost',
		'ip6-loopback',
		'ip6-localnet',
		'ip6-mcastprefix',
		'ip6-allnodes',
		'ip6-allrouters',
		'ip6-allhosts',
		'foo.ip6-localhost',
		'foo.localhost'
	])('skips the %s server host', async hostname => {
		serve(() => ok())

		const result = await upload(async () => conn('auth', hostname, 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)
		expect(new URL(requestedUrls[0]!).hostname).toBe('one.example.com')
	})

	it('does not report a credential-labelled hostname from an untrusted error', async () => {
		serve(() => {
			throw new Boom('refused', {
				statusCode: 413,
				data: { status: 413, hostname: 'auth-secret-token.example.com' }
			})
		})

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.hostname).toBe('one.example.com')
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('does not re-arm the dispatcher watchdog after headers arrive', async () => {
		let aborted = false
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable; signal?: AbortSignal }) => {
				options.signal?.addEventListener('abort', () => {
					aborted = true
				})
				// headers arrive while the file is still being pulled; the
				// body then takes longer than the idle timeout to arrive
				const body = new Readable({
					read() {}
				})
				setTimeout(() => options.body?.resume(), 20)
				setTimeout(() => body.push('{"url":"https://example.com/media",'), 80)
				setTimeout(() => body.push('"direct_path":"/media"}'), 180)
				setTimeout(() => body.push(null), 260)
				return { statusCode: 200, headers: {}, body }
			}
		}

		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 100 })

		expect(result.directPath).toBe('/media')
		expect(aborted).toBe(false)
	})

	it('stops pulling the file when the dispatcher answers early', async () => {
		const bigFile = path.join(os.tmpdir(), `test-upload-dispatcher-early-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFile, Buffer.alloc(4 * 1024 * 1024, 1))
		try {
			let bytes = 0
			const dispatcher = {
				dispatch: () => {},
				request: async (options: { body?: Readable }) => {
					options.body?.on('data', (chunk: Buffer) => {
						bytes += chunk.length
					})
					const body = new Readable({
						read() {}
					})
					setTimeout(() => {
						body.push('{"error":"too large"}')
						body.push(null)
					}, 100)
					return { statusCode: 413, headers: {}, body }
				}
			}

			const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
				fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
			})(bigFile, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

			expect(error.output.statusCode).toBe(413)
			expect(bytes).toBeLessThan(1024 * 1024)
		} finally {
			await fs.promises.unlink(bigFile).catch(() => {})
		}
	})

	it('stops pulling the file when fetch answers early', async () => {
		const bigFile = path.join(os.tmpdir(), `test-upload-fetch-early-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFile, Buffer.alloc(4 * 1024 * 1024, 1))
		try {
			let bytes = 0
			serve(async (_url, _call, init) => {
				const reader = (init?.body as ReadableStream<Uint8Array>).getReader()
				void (async () => {
					for (;;) {
						const { done, value } = await reader.read()
						if (done) {
							break
						}

						bytes += value.length
						await new Promise(resolve => setTimeout(resolve, 2))
					}
				})().catch(() => {})
				return {
					status: 413,
					headers: { get: () => null },
					body: {
						getReader: () => ({
							read: async () => {
								await new Promise(resolve => setTimeout(resolve, 300))
								return { done: true, value: undefined }
							},
							cancel: async () => {},
							releaseLock: () => {}
						}),
						cancel: async () => {}
					}
				} as unknown as Response
			})

			const error = await makeUpload(async () => conn('auth', 'one.example.com'))(bigFile, {
				fileEncSha256B64: 'abc',
				mediaType: 'image'
			}).catch(e => e)

			expect(error.output.statusCode).toBe(413)
			expect(bytes).toBeLessThan(1024 * 1024)
		} finally {
			await fs.promises.unlink(bigFile).catch(() => {})
		}
	})

	it.each([
		'media""id secret-token',
		'media id""secret-token',
		'media id"\\n" secret-token',
		'media "\\n" id secret-token',
		'au\u200b\u0001th=secret-token',
		'bea\ufeff\u0001rer secret-token',
		'tok\u200b\u0001en=secret-token',
		'au\nth=secret-token',
		'au\r\nth=secret-token',
		'auth @ secret-token',
		'auth # secret-token',
		'auth ( secret-token',
		'refused by auth-secret-token.example.com',
		'refused by media-id-secret-token.example.com',
		'refused by media.id.secret-token.example.com'
	])('redacts the round-15 credential form in %s', async reason => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('secret-token')
		expect(error.data.reason).toContain('[redacted]')
	})

	it('redacts a credential name split by every format character', async () => {
		const ranges: [number, number][] = [
			[0x00ad, 0x00ad],
			[0x0600, 0x0605],
			[0x061c, 0x061c],
			[0x06dd, 0x06dd],
			[0x070f, 0x070f],
			[0x0890, 0x0891],
			[0x08e2, 0x08e2],
			[0x180e, 0x180e],
			[0x200b, 0x200f],
			[0x202a, 0x202e],
			[0x2060, 0x2064],
			[0x2066, 0x206f],
			[0xfeff, 0xfeff],
			[0xfff9, 0xfffb],
			[0x110bd, 0x110bd],
			[0x110cd, 0x110cd],
			[0x13430, 0x1343f],
			[0x1bca0, 0x1bca3],
			[0x1d173, 0x1d17a],
			[0xe0001, 0xe0001],
			[0xe0020, 0xe007f]
		]
		let checked = 0
		for (const [from, to] of ranges) {
			for (let codePoint = from; codePoint <= to; codePoint++) {
				const char = String.fromCodePoint(codePoint)
				if (!/\p{Cf}/u.test(char)) {
					continue
				}

				checked++
				serve(() => Response.json({ error: `au${char}th=secret-token` }, { status: 413 }))
				const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
				expect(error.data.reason).not.toContain('secret-token')
			}
		}

		expect(checked).toBeGreaterThan(100)
	})

	it.each([
		[
			'head overlap',
			['s1.example.com', ...Array.from({ length: 40 }, (_, i) => `c${i + 1}.example.com`)],
			['s1.example.com'],
			'c31.example.com'
		],
		[
			'straddling overlap',
			[
				...Array.from({ length: 20 }, (_, i) => `c${i + 1}.example.com`),
				...Array.from({ length: 8 }, (_, i) => `s${i + 1}.example.com`),
				...Array.from({ length: 20 }, (_, i) => `d${i + 1}.example.com`)
			],
			Array.from({ length: 8 }, (_, i) => `s${i + 1}.example.com`),
			'd4.example.com'
		],
		[
			'canonical overlap',
			['S1.example.com:443.', ...Array.from({ length: 40 }, (_, i) => `c${i + 1}.example.com`)],
			['s1.example.com'],
			'c31.example.com'
		]
	])('backfills the host queue to the cap on %s', async (_name, custom, server, lastHost) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve(url => (new URL(url).hostname === lastHost ? ok() : new Response('{}', { status: 500 })))
		const customUploadHosts = custom.map(hostname => ({ hostname, maxContentLengthBytes: 1024 }))

		const result = makeUpload(async () => conn('auth', ...server), customUploadHosts)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})
		for (let attempt = 1; attempt < 32; attempt++) {
			await advanceUploadTimers(attempt === 1 ? 1000 : attempt === 2 ? 2000 : 4000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(32)
		expect(new URL(requestedUrls[31]!).hostname).toBe(lastHost)
	})

	it.each(['constructor', '__proto__', 'toString'])('rejects the prototype media type %s with 400', async mediaType => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: mediaType as never
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([
		'auth-secret-token.example.com',
		'media-id-secret-token.example.com',
		'media.id.secret-token.example.com',
		'secret-secret-token.example.com',
		'password-secret-token.example.com',
		'api-key-secret-token.example.com',
		'session-secret-token.example.com'
	])('does not report the credential-labelled tried host %s', async hostname => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const warns: string[] = []
		const warnObjects: unknown[] = []
		serve((_url, call) => (call === 1 ? new Response('{}', { status: 500 }) : ok()))

		const result = makeUpload(
			async () => conn('auth', hostname, 'two.example.com'),
			[],
			warns,
			{},
			warnObjects
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		// the retry warn is the log line that would carry the host: it
		// must actually have fired for this assertion to mean anything
		expect(requestedUrls).toHaveLength(2)
		expect(new URL(requestedUrls[0]!).hostname).toBe(hostname)
		expect(warnObjects.length).toBeGreaterThan(0)
		expect(JSON.stringify(warnObjects)).not.toContain('secret-token')
		expect(warns.join(' ')).not.toContain('secret-token')
	})

	it('bounds an over-long redirect Location instead of following it', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let calls = 0
		serve(() =>
			++calls === 1
				? new Response(null, { status: 307, headers: { location: `https://example.com/${'.'.repeat(9000)}` } })
				: ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('keeps a terminal dispatcher status when its headers and body getters throw', async () => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				options.body?.resume()
				return {
					statusCode: 413,
					get headers(): never {
						throw new Error('headers getter')
					},
					get body(): never {
						throw new Error('body getter')
					}
				}
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(1)
		expect(error.output.statusCode).toBe(413)
	})

	it('refreshes the media connection once on a malformed status, like an invalid response', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() =>
			++calls === 1
				? ({ status: 98, headers: { get: () => null }, body: { cancel: async () => {} } } as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it.each([204, 205])('treats a dispatcher %s answer as carrying no upload result', async statusCode => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				return ++calls === 1
					? { statusCode, headers: {}, body: Readable.from([]) }
					: {
							statusCode: 200,
							headers: {},
							body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
						}
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			},
			[],
			[],
			{ fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'] }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(calls).toBe(2)
	})

	it.each([204, 205])('treats a Node transport %s answer as carrying no upload result', async status => {
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				res.writeHead(status)
				res.end()
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			// the transport resolves undefined; the host loop above it
			// treats that as an invalid response and refreshes once
			await expect(
				uploadWithNodeHttp({
					url: `http://127.0.0.1:${port}/upload`,
					filePath: tempFilePath,
					headers: { 'Content-Type': 'application/octet-stream' }
				})
			).resolves.toBeUndefined()
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it.each([
		['shrinks', async (file: string) => fs.promises.truncate(file, 2)],
		['grows', async (file: string) => fs.promises.appendFile(file, 'extra bytes beyond the declared length')]
	])('fails instead of uploading when the file %s after it is statted', async (_name, mutate) => {
		const file = path.join(os.tmpdir(), `test-upload-mutate-${Date.now()}-${Math.random()}.txt`)
		await fs.promises.writeFile(file, 'upload content')
		try {
			let requests = 0
			const dispatcher = {
				dispatch: () => {},
				request: async (options: { body?: Readable }) => {
					requests++
					const ended = new Promise((resolve, reject) => {
						options.body?.on('end', resolve)
						options.body?.on('error', reject)
					})
					void ended.catch(() => {})
					options.body?.resume()
					await ended
					return {
						statusCode: 200,
						headers: {},
						body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
					}
				}
			}

			// the file is statted before the media connection is read and
			// streamed after it, so mutating inside the refresh is
			// provably after-stat/before-stream; mutating inside the
			// dispatcher request raced the already-piped file stream
			const error = await makeUpload(
				async () => {
					await mutate(file)
					return conn('auth', 'one.example.com')
				},
				[],
				[],
				{ fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'] }
			)(file, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

			expect(requests).toBe(1)

			expect(error).toBeInstanceOf(Error)
			expect(error.output?.statusCode).not.toBe(200)
			expect(JSON.stringify(error.data || {})).toContain('ERR_INVALID_ARG_VALUE')
		} finally {
			await fs.promises.unlink(file).catch(() => {})
		}
	})

	it('sends the validated header snapshot, not a mutated array alias', async () => {
		let seen: string | string[] | undefined
		const server = http.createServer((req, res) => {
			seen = req.headers['x-test']
			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end('{"url":"https://example.com/media","direct_path":"/media"}')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			const values = ['original']
			const result = uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: { 'x-test': values as unknown as string }
			})
			values[0] = 'mutated'
			values.push('injected')

			await expect(result).resolves.toMatchObject({ direct_path: '/media' })
			expect(seen).toBe('original')
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('keeps the Boom status in log fields when isBoom is hostile or false', () => {
		for (const isBoom of [false, 'throw'] as const) {
			const error = new Boom('refused', { statusCode: 413 })
			if (isBoom === 'throw') {
				Object.defineProperty(error, 'isBoom', {
					get() {
						throw new Error('isBoom getter')
					}
				})
			} else {
				Object.defineProperty(error, 'isBoom', { value: false })
			}

			expect(uploadErrorLogFields(error)).toMatchObject({ errorStatus: 413 })
		}
	})

	it('reads the logger level once and contains async logger failures at every level', async () => {
		let levelReads = 0
		const calls: string[] = []
		const logger = {
			get level() {
				levelReads++
				return 'info'
			},
			child: () => logger,
			trace: async () => {
				calls.push('trace')
				throw new Error('async logger')
			},
			debug: async () => {
				calls.push('debug')
				throw new Error('async logger')
			},
			info: async () => {
				calls.push('info')
				throw new Error('async logger')
			},
			warn: async () => {
				calls.push('warn')
				throw new Error('async logger')
			},
			error: async () => {
				calls.push('error')
				throw new Error('async logger')
			}
		}

		const guarded = safeUploadLogger(logger)!
		guarded.trace('x')
		guarded.debug('x')
		guarded.info('x')
		guarded.warn('x')
		guarded.error('x')
		await new Promise(resolve => setImmediate(resolve))

		expect(calls).toEqual(['trace', 'debug', 'info', 'warn', 'error'])
		expect(levelReads).toBe(1)
	})

	it('falls through a hanging fetch body cancel to the reader fallback', async () => {
		let released = false
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 307,
						headers: { get: (name: string) => (name === 'location' ? 'https://two.example.com/upload' : null) },
						body: {
							cancel: () => new Promise(() => {}),
							getReader: () => ({
								read: async () => ({ done: true, value: undefined }),
								cancel: () => new Promise(() => {}),
								releaseLock: () => {
									released = true
								}
							})
						}
					} as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		for (let i = 0; i < 100 && !released; i++) {
			await new Promise(resolve => setTimeout(resolve, 50))
		}

		expect(released).toBe(true)
		expect(requestedUrls).toHaveLength(2)
	})

	it('bounds a dispatcher that pulls the file then never answers headers', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				await new Promise(resolve => options.body?.on('end', resolve))
				await new Promise(resolve => setTimeout(resolve, 800))
				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 300 }).catch(e => e)

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.data.cause).toContain('Upload timeout')
	})

	it.each([
		['media"\n"id secret-token', 'media" "id [redacted]'],
		['media" "id secret-token', 'media" "id [redacted]'],
		['media";"id secret-token', 'media";"id [redacted]'],
		['media"%3d"id secret-token', 'media=id [redacted]'],
		['media\\"\\"id secret-token', 'media\\"\\"id [redacted]'],
		['"media"\n"id secret-token', '"media" "id [redacted]'],
		['med""ia id secret-token', 'med""ia id [redacted]'],
		['media","id secret-token', 'media","id [redacted]'],
		['author""ization: secret-token', 'author""ization: [redacted]'],
		['cook""ie: secret-token', 'cook""ie: [redacted]'],
		['auth-secret-token.example.com. failed', '[redacted]'],
		['media-id-secret-token.example.com. failed', '[redacted]'],
		['auth_secret-token.example.com failed', '[redacted]'],
		['media_id_secret-token.example.com failed', '[redacted]'],
		['auth-secret-token failed', '[redacted]'],
		['auth-secret-token..example.com failed', '[redacted]'],
		['auth%2dsecret-token.example.com failed', '[redacted]'],
		['auth%5fsecret-token.example.com failed', '[redacted]'],
		['auth%2esecret-token.example.com failed', '[redacted]'],
		['_secret-token.auth.example.com failed', '[redacted]'],
		['foo-auth-secret-token failed', '[redacted]'],
		['au\u0600th=secret-token', 'au th=[redacted]'],
		['au\u2060th=secret-token', 'au th=[redacted]'],
		['au\ufeffth=secret-token', 'au th=[redacted]'],
		['au\u{110bd}th=secret-token', 'au th=[redacted]'],
		['au\u{e0001}th=secret-token', 'au th=[redacted]'],
		['auth\u00a0secret-token', 'auth [redacted]'],
		['auth\u202fsecret-token', 'auth [redacted]']
	])('redacts the exact round-16 credential form %s', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBe(expected)
	})

	it.each([
		['Bearer"secret-token"', 'Bearer"[redacted]'],
		['Bearer"secret-token', 'Bearer"[redacted]'],
		['media"id" secret-token', 'media"id" [redacted]'],
		['auth: Bear""er secret-token', 'auth: [redacted]'],
		['auth""secret-token', 'auth""[redacted]'],
		['Bearer""secret-token', 'Bearer""[redacted]'],
		['media id-secret-token', '[redacted]'],
		['xbearer-secret-token', '[redacted]'],
		['secret-secret-token.example.com failed', '[redacted]'],
		['password-secret-token.example.com failed', '[redacted]'],
		['api-key-secret-token.example.com failed', '[redacted]'],
		['session-secret-token.example.com failed', '[redacted]'],
		['password: secret-token', 'password: [redacted]'],
		['api-key: secret-token', 'api-key: [redacted]'],
		['auth: cook""ie: a=secret-token; b=second-secret', 'auth: [redacted]'],
		['cookie: a=first;\n""b=secret-token', 'cookie: [redacted]'],
		['secret-token-auth', '[redacted]']
	])('redacts the exact round-18 credential form %s', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBe(expected)
	})

	it('redacts nested and folded forms split by percent-encoded spacing', async () => {
		for (const [reason, expected] of [
			['auth: Bea%01rer secret-token', 'auth: [redacted]'],
			['auth: Bear%40er secret-token', 'auth: [redacted]'],
			['cookie: a=first;\n%20b=secret-token', 'cookie: [redacted]']
		]) {
			serve(() => Response.json({ error: reason }, { status: 413 }))

			const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

			expect(error.data.reason).toBe(expected)
		}
	})

	it.each(['a', 'b', 'c', 'd'])('redacts a sentinel-separated secret ending in %s in one pass', async ending => {
		serve(() => Response.json({ error: `auth\u200bZQXW9${ending}` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBe('auth [redacted]')
	})

	it('stops at once when the file stream fails locally on a dispatcher redirect leg', async () => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				if (calls === 1) {
					options.body?.resume()
					return {
						statusCode: 302,
						headers: { location: 'https://two.example.com/upload' },
						body: Readable.from(['{}'])
					}
				}

				const failure = Object.assign(new Error('too many open files'), { code: 'EMFILE' })
				const failed = new Promise(resolve => options.body?.once('error', resolve))
				options.body?.destroy(failure)
				await failed
				throw failure
			}
		}

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com', 'two.example.com', 'three.example.com'),
			[],
			[],
			{
				fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
			}
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		// the inner leg classified the local failure; the outer leg must
		// not drop that mark and fail over to another host
		expect(calls).toBe(2)
		expect(error.code).toBe('EMFILE')
		expect(error.data.code).toBe('EMFILE')
	})

	it.each([
		[
			'a reader resolving null',
			() =>
				({
					status: 200,
					headers: { get: () => null },
					body: {
						getReader: () => ({ read: async () => null, cancel: async () => {}, releaseLock: () => {} }),
						cancel: async () => {}
					}
				}) as unknown as Response
		],
		[
			'a throwing body getter',
			() =>
				Object.defineProperty({ status: 200, headers: { get: () => null } }, 'body', {
					get() {
						throw new Error('auth=secret-token')
					}
				}) as unknown as Response
		],
		...[12345, null, new SharedArrayBuffer(8)].map(
			chunk =>
				[
					`a ${typeof chunk} chunk`,
					() =>
						({
							status: 200,
							headers: { get: () => null },
							body: {
								getReader: () => ({
									read: async () => ({ done: false, value: chunk }),
									cancel: async () => {},
									releaseLock: () => {}
								}),
								cancel: async () => {}
							}
						}) as unknown as Response
				] as [string, () => Response]
		)
	])('refreshes once on a malformed fetch 200 with %s', async (_name, malformed) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() => (++calls === 1 ? malformed() : ok()))

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
		expect(requestedUrls[1]).toContain('auth=fresh-auth')
	})

	it('cancels the reader and refreshes when its read getter throws on a 200', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let readerCancels = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 200,
						headers: { get: () => null },
						body: {
							getReader: () =>
								Object.defineProperty(
									{
										cancel: async () => {
											readerCancels++
										},
										releaseLock: () => {}
									},
									'read',
									{
										get() {
											throw new Error('read getter')
										}
									}
								),
							cancel: async () => {}
						}
					} as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(readerCancels).toBe(1)
		expect(refreshes).toEqual([false, true])
	})

	it('returns the iterator and refreshes when its next getter throws on a 200', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let returns = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 200,
						headers: { get: () => null },
						body: {
							cancel: async () => {},
							[Symbol.asyncIterator]: () =>
								Object.defineProperty(
									{
										return: async () => {
											returns++
											return { done: true, value: undefined }
										}
									},
									'next',
									{
										get() {
											throw new Error('next getter')
										}
									}
								)
						}
					} as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(returns).toBe(1)
		expect(refreshes).toEqual([false, true])
	})

	it.each([
		[
			'a throwing body getter',
			() =>
				Object.defineProperty({ statusCode: 200, headers: {} }, 'body', {
					get() {
						throw new Error('auth=secret-token')
					}
				})
		],
		['a number chunk', () => ({ statusCode: 200, headers: {}, body: Readable.from([12345]) })]
	])('refreshes once on a malformed dispatcher 200 with %s', async (_name, malformed) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				return ++calls === 1
					? malformed()
					: {
							statusCode: 200,
							headers: {},
							body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
						}
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			},
			[],
			[],
			{ fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'] }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(calls).toBe(2)
		expect(refreshes).toEqual([false, true])
	})

	it('keeps a 413 whose error body chunk is not bytes, without refreshing', async () => {
		const refreshes: boolean[] = []
		serve(
			() =>
				({
					status: 413,
					headers: { get: () => null },
					body: {
						getReader: () => ({
							read: async () => ({ done: false, value: 12345 }),
							cancel: async () => {},
							releaseLock: () => {}
						}),
						cancel: async () => {}
					}
				}) as unknown as Response
		)

		const error = await upload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com', 'two.example.com')
		}).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(error.data.status).toBe(413)
		expect(refreshes).toEqual([false])
		expect(requestedUrls).toHaveLength(1)
	})

	it('fails over when a fetch redirect Location is unreadable', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() =>
			++calls === 1
				? (Object.defineProperty({ status: 301, body: { cancel: async () => {} } }, 'headers', {
						get() {
							throw new Error('auth=secret-token')
						}
					}) as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com', 'two.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('fails over when a dispatcher redirect Location is unreadable', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				return ++calls === 1
					? Object.defineProperty({ statusCode: 301, body: Readable.from(['{}']) }, 'headers', {
							get() {
								throw new Error('auth=secret-token')
							}
						})
					: {
							statusCode: 200,
							headers: {},
							body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
						}
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return conn('auth', 'one.example.com', 'two.example.com')
			},
			[],
			[],
			{ fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'] }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(calls).toBe(2)
		expect(refreshes).toEqual([false])
	})

	it('does not report a credential-labelled host a redirect leg lands on', async () => {
		const warns: string[] = []
		let calls = 0
		serve(() =>
			++calls === 1
				? new Response(null, {
						status: 302,
						headers: { Location: 'https://auth-secret-token.example.com/upload' }
					})
				: Response.json({ error: 'refused' }, { status: 413 })
		)

		const error = await makeUpload(
			async () => conn('auth', 'one.example.com'),
			[],
			warns
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(error.data.hostname).toBeUndefined()
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
		expect(error.message).not.toContain('secret-token')
		expect(warns.join(' ')).not.toContain('secret-token')
	})

	it.each([99, 101])('stops at once on a dispatcher %s status', async statusCode => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				options.body?.resume()
				return { statusCode, headers: {}, body: Readable.from(['{}']) }
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(1)
		expect(error.data.status).toBe(statusCode)
		expect(error.output.statusCode).toBe(502)
	})

	it('stops at once on a 429', async () => {
		serve(() => new Response('{}', { status: 429 }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data.status).toBe(429)
		expect(requestedUrls).toHaveLength(1)
	})

	it.each([600, 999])('fails over to the next host on a %s status without refreshing', async status => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() =>
			++calls === 1
				? ({ status, headers: { get: () => null }, body: { cancel: async () => {} } } as unknown as Response)
				: ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com', 'two.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it.each([204, 205])('refreshes once on a Node transport %s answer in the host loop', async status => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let calls = 0
		const server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				calls++
				if (calls === 1) {
					res.writeHead(status)
					res.end()
				} else {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end('{"url":"https://example.com/media","direct_path":"/media"}')
				}
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as { port: number }
			// the agent speaks plain HTTP to the test server whatever the
			// URL scheme, so the Node transport runs against it directly
			class PlainAgent extends https.Agent {
				createConnection() {
					return net.connect(port, '127.0.0.1')
				}
			}

			const refreshes: boolean[] = []
			const result = makeUpload(
				async force => {
					refreshes.push(force)
					return conn('auth', 'one.example.com')
				},
				[{ hostname: `127.0.0.1:${port}`, maxContentLengthBytes: 1024 }],
				[],
				{ fetchAgent: new PlainAgent() as unknown as SocketConfig['fetchAgent'] }
			)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(refreshes).toEqual([false, true])
			expect(calls).toBe(2)
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('falls through to a reader cancel on the response when every earlier discard step fails', async () => {
		let readerCancels = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? ({
						status: 302,
						headers: { get: (name: string) => (name === 'location' ? 'https://two.example.com/media' : null) },
						cancel: async () => {
							throw new Error('cancel boom')
						},
						body: {
							cancel: async () => {
								throw new Error('body cancel boom')
							},
							getReader: () => {
								throw new Error('body reader boom')
							}
						},
						getReader: () => ({
							cancel: async () => {
								readerCancels++
							},
							releaseLock: () => {}
						})
					} as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		for (let i = 0; i < 100 && !readerCancels; i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(readerCancels).toBe(1)
	})

	it('discards through a reader when the body getter throws', async () => {
		let readerCancels = 0
		let calls = 0
		serve(() =>
			++calls === 1
				? (Object.defineProperty(
						{
							status: 302,
							headers: { get: (name: string) => (name === 'location' ? 'https://two.example.com/media' : null) },
							cancel: async () => {
								throw new Error('cancel boom')
							},
							getReader: () => ({
								cancel: async () => {
									readerCancels++
								},
								releaseLock: () => {}
							})
						},
						'body',
						{
							get() {
								throw new Error('body getter')
							}
						}
					) as unknown as Response)
				: ok()
		)

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		for (let i = 0; i < 100 && !readerCancels; i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(readerCancels).toBe(1)
	})

	it('keeps the guarded logger when its child() throws', () => {
		const seen: unknown[] = []
		const logger = {
			level: 'warn',
			child: () => {
				throw new Error('child boom')
			},
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: (obj: unknown, msg?: string) => seen.push([obj, msg]),
			error: () => {}
		}

		const safe = safeUploadLogger(logger)!
		expect(safe.level).toBe('warn')
		safe.child({ msgId: 'x' }).warn({ a: 1 }, 'still logging')
		expect(seen).toEqual([[{ a: 1 }, 'still logging']])
	})

	it.each(['\u0600\u2060', 'ha\u2060ndle', 'handle\u{e0001}'])(
		'drops a handle carrying format characters %s',
		async handle => {
			serve(() => ok({ handle }))

			const result = await upload(async () => conn('auth', 'one.example.com'))

			expect(result.directPath).toBe('/media')
			expect(result.handle).toBeUndefined()
		}
	)

	it('rejects a cover receipt whose meta_hmac carries several format characters', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		let calls = 0
		serve(() =>
			++calls === 1
				? Response.json({ fbid: '123', meta_hmac: 'hmac\u0600\u2060x', ts: 1700000000 })
				: Response.json({ fbid: '456', meta_hmac: 'hmac-token', ts: 1700000000 })
		)

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'biz-cover-photo'
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ fbid: '456' })
		expect(requestedUrls).toHaveLength(2)
	})

	it.each([
		[8192, 'three.example.com'],
		[8193, 'two.example.com']
	])('follows a redirect Location of %s characters only within the cap', async (length, secondHost) => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const base = 'https://three.example.com/'
		const location = base + 'a'.repeat(length - base.length)
		expect(location).toHaveLength(length)
		let calls = 0
		serve(() => (++calls === 1 ? new Response(null, { status: 307, headers: { location } }) : ok()))

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		// a followed redirect stays inside the attempt and schedules no
		// backoff; only the refused one fails over to the next host
		if (length > 8192) {
			await advanceUploadTimers(1000)
		}

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', secondHost])
	})

	it.each([
		[320, true],
		[321, false]
	])('accepts a custom hostname of %s characters only within the cap', async (length, accepted) => {
		const hostname = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'e'.repeat(length - 256)].join(
			'.'
		)
		expect(hostname).toHaveLength(length)
		serve(() => ok())

		const result = makeUpload(async () => conn('auth', 'one.example.com'), [{ hostname, maxContentLengthBytes: 1024 }])(
			tempFilePath,
			{ fileEncSha256B64: 'abc', mediaType: 'image' }
		)

		if (accepted) {
			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(new URL(requestedUrls[0]!).hostname).toHaveLength(320)
		} else {
			const error = await result.catch(e => e)
			expect(error.output.statusCode).toBe(400)
			expect(requestedUrls).toHaveLength(0)
		}
	})

	it.each([1024 * 1024 - 1, 1024 * 1024])('accepts a success body of exactly %s bytes', async length => {
		const prefix = '{"url":"https://example.com/media","direct_path":"/media","pad":"'
		const body = prefix + 'x'.repeat(length - prefix.length - 2) + '"}'
		expect(body).toHaveLength(length)
		serve(() => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)
	})

	it('treats a success body one byte over 1 MiB as an invalid response', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		const prefix = '{"url":"https://example.com/media","direct_path":"/media","pad":"'
		const body = prefix + 'x'.repeat(1024 * 1024 + 1 - prefix.length - 2) + '"}'
		let calls = 0
		serve(() =>
			++calls === 1 ? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }) : ok()
		)

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
	})

	it('reports no hosts instead of a raw TypeError when the host list slice is not iterable', async () => {
		const hosts = [{ hostname: 'one.example.com', maxContentLengthBytes: 1024 }] as unknown as {
			slice: () => number
		}
		hosts.slice = () => 42
		serve(() => ok())

		const error = await makeUpload(
			async () => ({ auth: 'auth', ttl: 60, hosts, fetchDate: new Date() }) as unknown as ReturnType<typeof conn>
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.message).toBe('Media upload failed on all hosts')
		expect(requestedUrls).toHaveLength(0)
	})

	it('refuses a lone surrogate in either locator', () => {
		expect(isUsableUploadDirectPath('/media\ud800x')).toBe(false)
		expect(isUsableUploadDirectPath('/media\udc00x')).toBe(false)
		expect(isUsableUploadUrl('https://example.com/media\ud800x')).toBe(false)
		expect(() => getUrlFromDirectPath('/media\ud800x')).toThrow('Invalid media directPath')
	})

	it('keeps the reason read before an async-iterable error body stalls', async () => {
		let returned = false
		const body = {
			[Symbol.asyncIterator]: () => {
				let yielded = false
				return {
					next: async () => {
						if (!yielded) {
							yielded = true
							return { done: false, value: new TextEncoder().encode('refused here') }
						}

						return new Promise(() => {})
					},
					return: async () => {
						returned = true
						return { done: true, value: undefined }
					}
				}
			},
			cancel: async () => {}
		}
		serve(
			() =>
				({
					status: 413,
					headers: { get: () => null },
					body
				}) as unknown as Response
		)

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image',
			timeoutMs: 200
		}).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(error.data.reason).toBe('refused here')
		expect(returned).toBe(true)
	})

	it.each([
		'auth: [redacted]secret-token',
		'bearer [redacted]secret-token',
		'media id: [redacted]secret-token',
		'cookie: [redacted]first-secret; b=second-secret',
		'authorization: [redacted]first-secret second-secret',
		'auth: cookie: a=first-secret; b=second-secret',
		'auth: authorization: first-secret second-secret',
		'Bearer cookie: a=first-secret; b=second-secret',
		'auth%00secret-token',
		'auth%2fsecret-token',
		'auth%40secret-token',
		'auth%5csecret-token',
		'auth%22secret-token%22',
		'au%01th=secret-token',
		'media%00id=secret-token',
		'cookie%00secret-token',
		'auth%c2%a0secret-token',
		'auth%e2%80%8bsecret-token',
		'auth%2500secret-token'
	])('redacts the composed credential in %s exactly', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toContain('refused')
		expect(error.data.reason).not.toContain('secret')
	})

	it.each([
		'{"meta_hmac":"secret-token","error":"refused"',
		'[{"meta_hmac":"secret-token"}]',
		'{"handle":"secret-token"',
		'{"direct_path":"/secret-token"'
	])('does not fall back to plain text for the JSON-looking error body %s', async body => {
		serve(() => new Response(body, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(error.data.reason).toBeUndefined()
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it.each([
		{ mediaType: ['image'] },
		{ mediaType: ['biz-cover-photo'] },
		{ mediaType: Symbol('image') },
		{ mediaType: { toString: (): string => 'image' } }
	])('refuses a non-string media type with a 400', async ({ mediaType }) => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: mediaType as never
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.data.status).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('bounds the server host scan by index, not by the slice iterator', async () => {
		let scanned = 0
		const hosts = [{ hostname: 'one.example.com', maxContentLengthBytes: 1024 }]
		Object.defineProperty(hosts, Symbol.iterator, {
			value: function* () {
				for (let i = 0; i < 100_000; i++) {
					scanned++
					yield { hostname: `h${i}.example.com`, maxContentLengthBytes: 1024 }
				}
			}
		})
		serve(() => new Response('refused', { status: 413 }))

		const error = await makeUpload(async () => ({ auth: 'auth', ttl: 60, hosts, fetchDate: new Date() }))(
			tempFilePath,
			{ fileEncSha256B64: 'abc', mediaType: 'image' }
		).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(scanned).toBe(0)
		expect(requestedUrls).toHaveLength(1)
		expect(requestedUrls[0]).toContain('one.example.com')
	})

	it.each([
		'auth: secret hunter2value',
		'auth: password: hunter2value',
		'token: session hunter2value',
		'auth: api-key hunter2value',
		'Bearer password hunter2value',
		'auth - hunter2value',
		'auth _ hunter2value',
		'auth"-" hunter2value',
		'auth: "-" hunter2value',
		'auth: "@" hunter2value',
		'auth: Bearer @ hunter2value',
		'Bearer # hunter2value',
		'auth%25c2%25a0hunter2value',
		'auth%25e2%2580%258bhunter2value',
		'au%25c2%25a0th=hunter2value',
		'au_th-hunter2value.example.com',
		'pass_word-hunter2value.example.com',
		'refused by xn--uth-hunter2value-sdn.example.com'
	])('redacts the round-19 composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
	})

	it('does not report a punycode host', async () => {
		const warns: string[] = []
		const warnObjects: unknown[] = []
		serve(() => new Response('{}', { status: 413 }))

		const error = await makeUpload(
			async () => conn('auth', 'xn--uth-hunter2value-sdn.example.com'),
			[],
			warns,
			{},
			warnObjects
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error.data.hostname).toBeUndefined()
		expect(JSON.stringify(error.data)).not.toContain('hunter2value')
		expect(JSON.stringify(warnObjects)).not.toContain('hunter2value')
		expect(warns.join(' ')).not.toContain('hunter2value')
	})

	it.each([
		'Refused: {"meta_hmac":"hunter2value","error":"refused"}',
		'x{"meta_hmac":"hunter2value"}',
		'Refused {"handle":"hunter2value"}'
	])('does not echo a prefixed JSON error body %s', async body => {
		serve(() => new Response(body, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBeUndefined()
		expect(JSON.stringify(error.data)).not.toContain('hunter2value')
	})

	it.each([
		'https://example.com/a/../b',
		'https://example.com/a/./b',
		'https://example.com/%2e%2e/b',
		'https://example.com/media/../../admin'
	])('refuses a plain dot-segment upload URL %s', url => {
		expect(isUsableUploadUrl(url)).toBe(false)
	})

	it('accepts a many-segment locator without a dot segment', () => {
		expect(isUsableUploadDirectPath('/a'.repeat(100_000))).toBe(true)
		expect(isUsableUploadDirectPath('/a'.repeat(100_000) + '/../b')).toBe(false)
	})

	it('sanitizes a percent run and a fold run in bounded time', async () => {
		serve(() =>
			Response.json({ error: 'x ' + '%3d'.repeat(1300) + ' cookie: a' + '\n%3d'.repeat(600) }, { status: 413 })
		)
		const started = Date.now()

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(Date.now() - started).toBeLessThan(1000)
	})

	it.each([
		'auth: Bea\r\nrer hunter2value',
		'auth: cook\r\nie: a=hunter2value; b=secondvalue',
		'auth: authori\nzation: hunter2value',
		'auth: cookie:\r\na=hunter2value; b=secondvalue',
		'auth: authorization:\r\nhunter2value',
		'au\r\nth-hunter2value.example.com',
		'au%01th-hunter2value.example.com',
		'media%20id-hunter2value.example.com',
		'meta_hmac=hunter2value',
		'handle=hunter2value',
		'direct_path=/hunter2value',
		'thumbnail_direct_path=/hunter2value',
		'auth: meta_hmac hunter2value',
		'meta-hmac-hunter2value.example.com'
	])('redacts the round-20 composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
		expect(error.data.reason).not.toContain('secondvalue')
	})

	it.each(['"meta_hmac: hunter2value"', '123', 'true'])('does not echo a JSON non-record error body %s', async body => {
		serve(() => new Response(body, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBeUndefined()
	})

	it('refuses a format character in either locator', () => {
		expect(isUsableUploadDirectPath('/\u200b')).toBe(false)
		expect(isUsableUploadDirectPath('/media\u200bx')).toBe(false)
		expect(isUsableUploadUrl('https://example.com/\u200b')).toBe(false)
		expect(isUsableUploadUrl('https://exa\u200bmple.com/media')).toBe(false)
	})

	it('refreshes once when a mutating read getter throws on the second access', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() => {
			if (++calls > 1) {
				return ok()
			}

			let accesses = 0
			const reader = {
				get read() {
					if (++accesses > 1) {
						throw new Error('mutating read')
					}

					return async () => ({ done: false, value: new TextEncoder().encode('{}') })
				},
				cancel: async () => {},
				releaseLock: () => {}
			}
			return {
				status: 200,
				headers: { get: () => null },
				body: { getReader: () => reader }
			} as unknown as Response
		})

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('refreshes once when a mutating next getter throws on the second access', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() => {
			if (++calls > 1) {
				return ok()
			}

			let accesses = 0
			const body = {
				[Symbol.asyncIterator]: () => ({
					get next() {
						if (++accesses > 1) {
							throw new Error('mutating next')
						}

						return async () => ({ done: false, value: new TextEncoder().encode('{}') })
					},
					return: async () => ({ done: true, value: undefined })
				}),
				cancel: async () => {}
			}
			return { status: 200, headers: { get: () => null }, body } as unknown as Response
		})

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
	})

	it('sends exactly the counted Content-Length over a caller case-variant', async () => {
		const seen: Record<string, string | string[] | undefined>[] = []
		const server = http.createServer((req, res) => {
			seen.push(req.headers)
			req.resume()
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end('{"url":"https://example.com/media","direct_path":"/media"}')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const port = (server.address() as net.AddressInfo).port
			await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: { 'cOnTeNt-LeNgTh': '999999', 'Content-Type': 'application/octet-stream' }
			})

			const size = (await fs.promises.stat(tempFilePath)).size
			expect(seen[0]?.['content-length']).toBe(String(size))
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('refuses a sparse header array instead of sending an undefined value', async () => {
		const sparse: string[] = []
		sparse[1] = 'value'
		const error = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: tempFilePath,
			headers: { 'X-Test': sparse } as never
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.data.status).toBe(400)
	})

	it.each([
		'meta-hmac-hunter2value.example.com',
		'metahmac-hunter2value.example.com',
		'meta.hmac.hunter2value.example.com',
		'handle-hunter2value.example.com',
		'han.dle.hunter2value.example.com',
		'direct-path-hunter2value.example.com',
		'directpath-hunter2value.example.com',
		'direct.path.hunter2value.example.com'
	])('does not report the credential-labelled host %s', async hostname => {
		const warns: string[] = []
		const warnObjects: unknown[] = []
		serve(() => new Response('{}', { status: 413 }))

		const error = await makeUpload(
			async () => conn('auth', hostname),
			[],
			warns,
			{},
			warnObjects
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(requestedUrls).toHaveLength(1)
		expect(new URL(requestedUrls[0]!).hostname).toBe(hostname)
		expect(error.data.status).toBe(413)
		expect(error.data.hostname).toBeUndefined()
		expect(JSON.stringify(error.data)).not.toContain('hunter2value')
		expect(JSON.stringify(warnObjects)).not.toContain('hunter2value')
		expect(warns.join(' ')).not.toContain('hunter2value')
	})

	it.each([
		'/%2e%2e%3bx',
		'/..%3bx',
		'/%2e.%3bx',
		'/.%2e%3bx',
		'/%2e%3bx',
		'/%2e%2e%3fx',
		'/..%23x',
		'/a/%2e%2e%3bx/b'
	])('refuses an encoded-marker dot-segment direct path %s', directPath => {
		expect(isUsableUploadDirectPath(directPath)).toBe(false)
		expect(isUsableUploadUrl(`https://example.com${directPath}`)).toBe(false)
		expect(() => getUrlFromDirectPath(directPath)).toThrow('Invalid media directPath')
	})

	it.each(['/abcdef%3bx', '/abcdefg%3bx', '/%2e%2e%2e%3bx', '/a/b;param'])(
		'accepts a file segment with an encoded marker %s',
		directPath => {
			expect(isUsableUploadDirectPath(directPath)).toBe(true)
		}
	)

	it.each([
		'xn\u200b--hunter2value.example.com',
		'x\u200bn--hunter2value.example.com',
		'xn-\u200b-hunter2value.example.com',
		'xn--\u200bhunter2value.example.com',
		'xn%2d%2dhunter2value.example.com',
		'%78n--hunter2value.example.com',
		'xn%01--hunter2value.example.com',
		'xn--hunter2value%2eexample.com',
		'xn__hunter2value.example.com',
		'xn-_hunter2value.example.com',
		'xn--hunter2value_secondsecret.example.com',
		'xn""--hunter2value.example.com',
		'xn" "--hunter2value.example.com',
		'auth: Bea" "rer hunter2value',
		'auth: Bea"\n"rer hunter2value',
		'auth: api" "key hunter2value',
		'auth: cook" "ie: a=hunter2value; b=secondvalue',
		'auth: medi\na id hunter2value',
		'auth""y: hunter2value',
		'auth" "y: hunter2value',
		'auth%01y: hunter2value',
		'auth\ny: hunter2value',
		'secret""key: hunter2value',
		'bearer""y hunter2value'
	])('redacts the round-21 composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
		expect(error.data.reason).not.toContain('secondvalue')
		expect(error.data.reason).not.toContain('secondsecret')
	})

	it.each(['throw', 'symbol', 'bigint'])(
		'reports no hosts instead of a raw length trap (%s) from the host list slice',
		async kind => {
			const hosts = [{ hostname: 'one.example.com', maxContentLengthBytes: 1024 }] as unknown as {
				slice: () => unknown
			}
			hosts.slice = () =>
				new Proxy([{ hostname: 'one.example.com', maxContentLengthBytes: 1024 }], {
					get: (target, prop, receiver) => {
						if (prop === 'length') {
							if (kind === 'throw') {
								throw new Error('hunter2value length trap')
							}

							return kind === 'symbol' ? Symbol('length') : 10n
						}

						return Reflect.get(target, prop, receiver)
					}
				})
			serve(() => ok())

			const error = await makeUpload(
				async () => ({ auth: 'auth', ttl: 60, hosts, fetchDate: new Date() }) as unknown as ReturnType<typeof conn>
			)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

			expect(error).toBeInstanceOf(Boom)
			expect(error.message).toBe('Media upload failed on all hosts')
			expect(JSON.stringify(error.data)).not.toContain('hunter2value')
			expect(requestedUrls).toHaveLength(0)
		}
	)

	it('refreshes once when a fetch reader chunk is not usable', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() => {
			if (++calls > 1) {
				return ok()
			}

			const backing = new ArrayBuffer(2)
			const chunk = new DataView(backing)
			structuredClone(backing, { transfer: [backing] })
			let read = false
			const reader = {
				read: async () => {
					if (!read) {
						read = true
						return { done: false, value: chunk }
					}

					return { done: true, value: undefined }
				},
				cancel: async () => {},
				releaseLock: () => {}
			}
			return {
				status: 200,
				headers: { get: () => null },
				body: { getReader: () => reader }
			} as unknown as Response
		})

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
	})

	it('encrypts with a throwing logger instead of failing on it', async () => {
		const logger = createLogger()
		logger.debug = () => {
			throw new Error('logger exploded')
		}

		logger.error = () => Promise.reject(new Error('logger exploded'))
		const result = await encryptedStream(Buffer.from('hello media'), 'image', { logger })
		try {
			expect(result.fileLength).toBe(11)
			expect(result.encFilePath).toBeTruthy()
		} finally {
			await fs.promises.unlink(result.encFilePath).catch(() => {})
		}
	})

	it.each([
		'directpat\u0001h: hunter2value',
		'directpat%01h: hunter2value',
		'directpat""h: hunter2value',
		'directpat\u0001h-hunter2value.example.com',
		'xn"--"hunter2value.example.com',
		"xn'--'hunter2value.example.com",
		'xn"%2d%2d"hunter2value.example.com',
		'xn"__"hunter2value.example.com',
		'xn\\--hunter2value.example.com',
		'xn;--hunter2value.example.com',
		'xn"/"--hunter2value.example.com',
		'auth\ny\nz: hunter2value',
		'auth"";y\nz: hunter2value',
		'auth""foo bar baz: hunter2value',
		'xn,--hunter2value.example.com',
		'xn@--hunter2value.example.com',
		'xn--;hunter2value.example.com'
	])('redacts the round-22 composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
	})

	it('refuses a redirect to port 0 and tries the next host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) =>
			call === 1 ? new Response(null, { status: 302, headers: { location: 'https://two.example.com:0/upload' } }) : ok()
		)

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual(['one.example.com', 'two.example.com'])
	})

	it('rejects an unknown media type instead of deriving keys for it', () => {
		for (const type of ['bogus', 'constructor']) {
			try {
				hkdfInfoKey(type as never)
				throw new Error('expected a throw')
			} catch (error) {
				expect((error as Boom).output.statusCode).toBe(400)
			}
		}
	})

	it('caps a chunk whose byteLength getter lies about its size', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let getterReads = 0
		let calls = 0
		serve(() => {
			if (++calls > 1) {
				return ok()
			}

			// a valid answer padded past the cap: reading the lying
			// getter would accept it on the first host with no refresh,
			// so only the intrinsic length truncates and refreshes
			const prefix = new TextEncoder().encode('{"url":"https://example.com/media","direct_path":"/media"}')
			const chunk = new Uint8Array(1024 * 1024 + 100).fill(0x20)
			chunk.set(prefix)
			Object.defineProperty(chunk, 'byteLength', {
				get: () => {
					getterReads++
					return prefix.length
				}
			})
			let read = false
			const reader = {
				read: async () => {
					if (!read) {
						read = true
						return { done: false, value: chunk }
					}

					return { done: true, value: undefined }
				},
				cancel: async () => {},
				releaseLock: () => {}
			}
			return {
				status: 200,
				headers: { get: () => null },
				body: { getReader: () => reader }
			} as unknown as Response
		})

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(getterReads).toBe(0)
	})

	it('refreshes once when a dispatcher chunk is a detached DataView', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				await new Promise(resolve => options.body?.on('end', resolve))
				if (++calls > 1) {
					return {
						statusCode: 200,
						headers: {},
						body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
					}
				}

				const backing = new ArrayBuffer(2)
				const chunk = new DataView(backing)
				structuredClone(backing, { transfer: [backing] })
				return { statusCode: 200, headers: {}, body: Readable.from([chunk]) }
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			},
			[],
			[],
			{ fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'] }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
	})

	it.each([
		'auth',
		'token',
		'cookie',
		'authorization',
		'bearer',
		'basic',
		'digest',
		'secret',
		'password',
		'session',
		'apiKey',
		'mediaId',
		'metaHmac',
		'handle',
		'directPath'
	])('redacts a secret glued to the %s stem in one label', async stem => {
		serve(() => Response.json({ error: `refused ${stem}hunter2value here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
	})

	it.each(['authToken', 'sessionId', 'refreshToken', 'apiKey', 'mediaId', 'metaHmac', 'directPath'])(
		'keeps the pure credential name %s and redacts its value',
		async name => {
			serve(() => Response.json({ error: `${name} hunter2value` }, { status: 413 }))

			const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

			expect(error.data.reason).toBe(`${name} [redacted]`)
		}
	)

	it.each([
		'xn"".--hunter2value.example.com',
		'xn\\"".--hunter2value.example.com',
		'xn"--".hunter2value.example.com',
		'media- id hunter2value',
		'med-ia id hunter2value',
		'media i-d hunter2value',
		'media i d hunter2value',
		'\u0430uth-hunter2value.example.com',
		'\uff41\uff55\uff54\uff48-hunter2value.example.com',
		'auth\u3002hunter2value.example.com',
		'auth\uff0ehunter2value.example.com',
		't\u043eken-hunter2value.example.com'
	])('redacts the composed credential host or name in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
	})

	it.each(['url', 'direct_path', 'handle', 'meta_hmac', 'metadata_url', 'dash_manifest_url'])(
		'refreshes once when a success %s carries invalid UTF-8 bytes',
		async field => {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
			const refreshes: boolean[] = []
			let calls = 0
			serve(() => {
				if (++calls > 1) {
					return ok()
				}

				const body = Buffer.concat([
					Buffer.from(`{"url":"https://example.com/media","direct_path":"/media","${field}":"bad`),
					Buffer.from([0xff]),
					Buffer.from('value"}')
				])
				return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
			})

			const result = upload(async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			})
			await advanceUploadTimers(1000)

			await expect(result).resolves.toMatchObject({ directPath: '/media' })
			expect(refreshes).toEqual([false, true])
			expect(requestedUrls).toHaveLength(2)
		}
	)

	it('accepts a legit replacement character in a success handle', async () => {
		serve(() => ok({ handle: 'bad\ufffdvalue' }))

		const result = await upload(async () => conn('auth', 'one.example.com'))

		expect(result.handle).toBe('bad\ufffdvalue')
		expect(requestedUrls).toHaveLength(1)
	})

	it('refreshes once when a string chunk carries a lone surrogate', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const refreshes: boolean[] = []
		let calls = 0
		serve(() => {
			if (++calls > 1) {
				return ok()
			}

			let read = false
			const reader = {
				read: async () => {
					if (!read) {
						read = true
						return {
							done: false,
							value: '{"url":"https://example.com/media","direct_path":"/media","handle":"bad\ud800value"}'
						}
					}

					return { done: true, value: undefined }
				},
				cancel: async () => {},
				releaseLock: () => {}
			}
			return { status: 200, headers: { get: () => null }, body: { getReader: () => reader } } as unknown as Response
		})

		const result = upload(async force => {
			refreshes.push(force)
			return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
		})
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
	})

	it('keeps the dispatcher error body grace inside the timeout', async () => {
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				options.body?.resume()
				const body = new Readable({ read() {} })
				body.push('{"error":"too large"}')
				return { statusCode: 413, headers: {}, body }
			}
		}
		const started = Date.now()

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 50 }).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(Date.now() - started).toBeLessThan(500)
	})

	it('keeps the Node error body grace inside the timeout', async () => {
		const server = http.createServer((req, res) => {
			req.resume()
			res.writeHead(413, { 'content-type': 'application/json' })
			res.write('{"error":"too large"}')
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as net.AddressInfo
			const started = Date.now()
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 50
			}).catch(e => e)

			expect(error.data.status).toBe(413)
			expect(Date.now() - started).toBeLessThan(500)
		} finally {
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it.each([102, 103, 199])('stops at once on a dispatcher %s status', async statusCode => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { body?: Readable }) => {
				calls++
				options.body?.resume()
				return { statusCode, headers: {}, body: Readable.from(['{}']) }
			}
		}

		const error = await makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(calls).toBe(1)
		expect(error.data.status).toBe(statusCode)
		expect(error.output.statusCode).toBe(502)
	})

	it.each([102, 103, 199])('stops at once on a fetch %s status', async status => {
		serve(() => ({ status, headers: { get: () => null }, body: { cancel: async () => {} } }) as unknown as Response)

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(requestedUrls).toHaveLength(1)
		expect(error.data.status).toBe(status)
		expect(error.output.statusCode).toBe(502)
	})

	it('reports a Node 101 upgrade answer as a 502 with its status', async () => {
		const sockets = new Set<net.Socket>()
		const server = net.createServer(socket => {
			sockets.add(socket)
			socket.once('data', () => {
				socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as net.AddressInfo
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 2000
			}).catch(e => e)

			expect(error.data.status).toBe(101)
			expect(error.output.statusCode).toBe(502)
		} finally {
			for (const socket of sockets) socket.destroy()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it.each([102, 103, 199])('consumes a Node %s informational answer before the final response', async status => {
		const sockets = new Set<net.Socket>()
		const server = net.createServer(socket => {
			sockets.add(socket)
			socket.once('data', () => {
				const body = '{"url":"https://example.com/media","direct_path":"/media"}'
				socket.write(
					`HTTP/1.1 ${status} Info\r\n\r\nHTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`
				)
				socket.end()
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as net.AddressInfo
			const result = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/upload`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 2000
			})

			expect(result?.direct_path).toBe('/media')
		} finally {
			for (const socket of sockets) socket.destroy()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it.each([
		[16 * 1024 - 1, true],
		[16 * 1024, true],
		[16 * 1024 + 1, false]
	])('caps an error body at the 16 KiB boundary (%s bytes)', async (size, hasReason) => {
		const overhead = '{"error":""}'.length
		const body = `{"error":"${'a'.repeat(size - overhead)}"}`
		expect(body.length).toBe(size)
		serve(() => new Response(body, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(error.data.reason !== undefined).toBe(hasReason)
	})

	it('does not let a cause-chain local code stop every host', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => {
			if (call === 1) {
				const cause = new Error('local') as Error & { code: string }
				cause.code = 'ENOENT'
				const error = new Error('refused') as Error & { code: string; cause: Error }
				error.code = 'ECONNREFUSED'
				error.cause = cause
				throw error
			}

			return ok()
		})

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls).toHaveLength(2)
	})

	it('uploads with a throwing logger getter on the options', async () => {
		serve(() => ok())
		const config = {
			customUploadHosts: [],
			options: {}
		} as Partial<SocketConfig> as SocketConfig
		Object.defineProperty(config, 'logger', {
			get() {
				throw new Error('auth=secret-token')
			}
		})

		const result = await getWAUploadToServer(config, async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})

		expect(result.directPath).toBe('/media')
	})

	it.each(['bogus', 'constructor', 123])('refuses a hostile custom host list %s', async shape => {
		serve(() => ok())
		const hosts =
			shape === 'bogus'
				? { map: () => 'ab' }
				: shape === 'constructor'
					? [
							{
								get hostname() {
									throw new Error('auth=secret-token')
								}
							}
						]
					: Array.from({ length: 5000 }, () => ({ hostname: 'one.example.com' }))

		const error = await makeUpload(async () => conn('auth', 'one.example.com'), hosts as never)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
		expect(requestedUrls).toHaveLength(0)
	})

	it.each([-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY])(
		'refuses an invalid direct fileSize %s before the wire',
		async fileSize => {
			const error = await uploadWithNodeHttp({
				url: 'https://one.example.com/upload',
				filePath: tempFilePath,
				headers: {},
				fileSize
			}).catch(e => e)

			expect(error).toBeInstanceOf(Boom)
			expect(error.data.status).toBe(400)
		}
	)

	it('reports a missing direct file without its local path', async () => {
		const missing = path.join(os.tmpdir(), 'secret-dir-name', 'nope.bin')
		const error = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: missing,
			headers: {}
		}).catch(e => e)

		expect(error.code).toBe('ENOENT')
		expect(error.message).not.toContain('secret-dir-name')
	})

	it('classifies a mutating dispatcher getter once', async () => {
		let dispatchReads = 0
		let requestCalls = 0
		const dispatcher = {
			get dispatch() {
				dispatchReads++
				return dispatchReads <= 2 ? () => {} : undefined
			},
			request: async (options: { body?: Readable }) => {
				requestCalls++
				options.body?.resume()
				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}

		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		expect(result.directPath).toBe('/media')
		expect(requestCalls).toBe(1)
	})

	it('keeps a Node terminal status when its headers getter throws', async () => {
		class EvilAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const message = new http.IncomingMessage(null as never)
				message.statusCode = 413
				Object.defineProperty(message, 'headers', {
					get() {
						throw new Error('auth=secret-token')
					}
				})
				queueMicrotask(() => req.emit('response', message))
				queueMicrotask(() => message.push('{"error":"too large"}'))
				queueMicrotask(() => message.push(null))
			}
		}

		const error = await uploadWithNodeHttp({
			url: 'http://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			agent: new EvilAgent() as never
		}).catch(e => e)

		expect(error.data.status).toBe(413)
		expect(error.message).not.toContain('secret-token')
	})

	it('refreshes once when a Node statusCode getter throws', async () => {
		const refreshes: boolean[] = []
		let calls = 0
		class EvilAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				calls++
				const message = new http.IncomingMessage(new net.Socket())
				if (calls === 1) {
					Object.defineProperty(message, 'statusCode', {
						get() {
							throw new Error('auth=secret-token')
						}
					})
				} else {
					message.statusCode = 200
					message.headers = {}
				}

				queueMicrotask(() => req.emit('response', message))
				if (calls > 1) {
					queueMicrotask(() => message.push('{"url":"https://example.com/media","direct_path":"/media"}'))
					queueMicrotask(() => message.push(null))
				}
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			},
			[],
			[],
			{ options: { agent: new EvilAgent() } }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(calls).toBe(2)
	})

	it('refreshes once when Node agent construction throws a 401 synchronously', async () => {
		const refreshes: boolean[] = []
		let calls = 0
		class EvilAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				calls++
				if (calls === 1) {
					throw new Boom('unauthorized', { statusCode: 401 })
				}

				const message = new http.IncomingMessage(new net.Socket())
				message.statusCode = 200
				message.headers = {}
				queueMicrotask(() => req.emit('response', message))
				queueMicrotask(() => message.push('{"url":"https://example.com/media","direct_path":"/media"}'))
				queueMicrotask(() => message.push(null))
			}
		}

		const result = makeUpload(
			async force => {
				refreshes.push(force)
				return force ? conn('fresh-auth', 'two.example.com') : conn('stale-auth', 'one.example.com')
			},
			[],
			[],
			{ options: { agent: new EvilAgent() } }
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(refreshes).toEqual([false, true])
		expect(calls).toBe(2)
	})

	it('fails over when Node agent construction throws a 503 synchronously', async () => {
		let calls = 0
		class EvilAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				calls++
				if (calls === 1) {
					throw new Boom('unavailable', { statusCode: 503 })
				}

				const message = new http.IncomingMessage(new net.Socket())
				message.statusCode = 200
				message.headers = {}
				queueMicrotask(() => req.emit('response', message))
				queueMicrotask(() => message.push('{"url":"https://example.com/media","direct_path":"/media"}'))
				queueMicrotask(() => message.push(null))
			}
		}

		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			options: { agent: new EvilAgent() }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(calls).toBe(2)
	})

	it('settles a fetch upload when the file stream errors, even with timeoutMs 0', async () => {
		const vanishing = path.join(os.tmpdir(), `test-upload-vanish-${Date.now()}.txt`)
		await fs.promises.writeFile(vanishing, 'upload content')
		serve(async (_url, _call, init) => {
			const reader = (init?.body as ReadableStream).getReader()
			for (;;) {
				const { done } = await reader.read()
				if (done) {
					break
				}
			}

			return ok()
		})

		const result = makeUpload(async () => {
			await fs.promises.unlink(vanishing).catch(() => {})
			return conn('auth', 'one.example.com', 'two.example.com')
		})(vanishing, { fileEncSha256B64: 'abc', mediaType: 'image', timeoutMs: 0 })
		const settled = await Promise.race([
			result.then(
				() => 'resolved',
				error => error
			),
			new Promise(resolve => setTimeout(() => resolve('pending'), 5000))
		])

		expect(settled).not.toBe('pending')
		expect(settled).not.toBe('resolved')
		expect((settled as { code?: string }).code).toBe('ENOENT')
		expect((settled as Error).message).not.toContain(vanishing)
		expect(requestedUrls).toHaveLength(1)
	})
	it.each([
		'refused:xn\\--hunter2value.example.com',
		'host:xn"--hunter2value.example.com',
		'host/xn;--hunter2value.example.com',
		'x\\-n--hunter2value.example.com',
		'x%2dn--hunter2value.example.com',
		'x"-"n--hunter2value.example.com',
		'x-n--hunter2value.example.com',
		'xn.-hunter2value.example.com',
		'xn_hunter2value.example.com',
		'xn"\\n"--hunter2value.example.com',
		'xn\\n--hunter2value.example.com',
		'xn\\a--hunter2value.example.com',
		'\u0445n--hunter2value.example.com',
		'\uff58\uff4e--hunter2value.example.com',
		'xn\uff0d\uff0dhunter2value.example.com',
		'xn\u201c\u201d--hunter2value.example.com',
		'xn--\u0301hunter2value.example.com',
		'to\u043aen-hunter2value.example.com',
		'aut\u043d-hunter2value.example.com',
		'\u03b2earer-hunter2value.example.com',
		'\u00e0uth-hunter2value.example.com',
		'auth\u0301-hunter2value.example.com',
		'auth\uff0dhunter2value.example.com',
		'auth\uff61hunter2value.example.com',
		'\u0430uth-hunter2value',
		'\u0441ookie: a=hunter2value',
		'\u0430uth=hunter2value',
		'\uff41\uff55\uff54\uff48=hunter2value'
	])('redacts the round-24 composed credential in %s', async reason => {
		serve(() => Response.json({ error: `refused ${reason} here` }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).not.toContain('hunter2value')
	})

	it('captures the custom host list length once', async () => {
		let lengthReads = 0
		const hosts = new Proxy([{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }], {
			get: (target, prop, receiver) => {
				if (prop === 'length') {
					return ++lengthReads === 1 ? 1 : Number.POSITIVE_INFINITY
				}

				return Reflect.get(target, prop, receiver)
			}
		})
		serve(() => ok())

		const result = await makeUpload(async () => conn('auth', 'server.example.com'), hosts)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)
		expect(new URL(requestedUrls[0]!).hostname).toBe('custom.example.com')
	})

	it('terminates when a custom hostname getter grows the list', async () => {
		const hosts: { hostname: string; maxContentLengthBytes: number }[] = []
		hosts.push({
			get hostname() {
				hosts.push({ hostname: 'bad host!', maxContentLengthBytes: 1024 })
				return 'custom.example.com'
			},
			maxContentLengthBytes: 1024
		})
		serve(() => ok())

		const result = await makeUpload(async () => conn('auth', 'server.example.com'), hosts)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)
	})

	it.each([Number.NaN, 1.5, '1', -1, Number.POSITIVE_INFINITY])(
		'refuses a custom host list with a %s length',
		async length => {
			const hosts = new Proxy([{ hostname: 'custom.example.com', maxContentLengthBytes: 1024 }], {
				get: (target, prop, receiver) => (prop === 'length' ? length : Reflect.get(target, prop, receiver))
			})
			serve(() => ok())

			const error = await makeUpload(async () => conn('auth', 'server.example.com'), hosts as never)(tempFilePath, {
				fileEncSha256B64: 'abc',
				mediaType: 'image'
			}).catch(e => e)

			expect(error).toBeInstanceOf(Boom)
			expect(error.output.statusCode).toBe(400)
			expect(requestedUrls).toHaveLength(0)
		}
	)

	it.each([
		['auth\uff1ahunter2value', 'auth:[redacted]'],
		['auth\uff1bhunter2value', 'auth;[redacted]'],
		['auth\uff0chunter2value', 'auth,[redacted]'],
		['cookie\uff1aa=hunter2value', 'cookie:[redacted]'],
		['auth \uff1d hunter2value', 'auth = [redacted]'],
		['auth \uff1a hunter2value', 'auth : [redacted]'],
		['media id\uff1ahunter2value', 'media id:[redacted]'],
		['media id\uff1dhunter2value', 'media id=[redacted]'],
		['auth\uff3ftoken hunter2value', 'auth_token [redacted]'],
		['auth\uff02\uff02hunter2value', 'auth""[redacted]'],
		['\uff02auth\uff02:hunter2value', '"auth":[redacted]'],
		['auth\uff08hunter2value\uff09', 'auth([redacted]'],
		['auth%ef%bc%9ahunter2value', 'auth [redacted]'],
		['auth%ef%bc%9dhunter2value', 'auth [redacted]'],
		['auth\uff053Dhunter2value', 'auth=[redacted]'],
		['\u0430uth:hunter2value', 'auth:[redacted]'],
		['\uff41\uff55\uff54\uff48\uff1ahunter2value', 'auth:[redacted]'],
		['\u0430uthhunter2value', '[redacted]'],
		['xn-b', '[redacted]']
	])('redacts the fullwidth-delimiter credential in %s exactly', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.data.reason).toBe(expected)
	})

	it('accepts a custom host list at the 4096 cap and refuses one past it', async () => {
		const hosts = Array.from({ length: 4096 }, (_, i) => ({
			hostname: `h${i}.example.com`,
			maxContentLengthBytes: 1024
		}))
		serve(() => ok())

		const result = await makeUpload(async () => conn('auth', 'server.example.com'), hosts)(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'image'
		})

		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)

		requestedUrls = []
		const error = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[...hosts, { hostname: 'extra.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('does not let a cause-chain code stop failover after a redirect', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		serve((_url, call) => {
			if (call === 1) {
				return new Response(null, { status: 302, headers: { location: 'https://target.example.com/upload' } })
			}

			if (call === 2) {
				throw Object.assign(new Error('refused'), { cause: { code: 'ENOENT' } })
			}

			return ok()
		})

		const result = upload(async () => conn('auth', 'one.example.com', 'two.example.com'))
		await advanceUploadTimers(1000)

		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(requestedUrls.map(url => new URL(url).hostname)).toEqual([
			'one.example.com',
			'target.example.com',
			'two.example.com'
		])
	})

	it.each([
		['auth\ufe0f=ZXQ9W8E7R6T5', 'auth =[redacted]'],
		['au\ufe0fth=ZXQ9W8E7R6T5', 'au th=[redacted]'],
		['auth\u20d0=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['auth \ufe0f ZXQ9W8E7R6T5', 'auth   [redacted]'],
		['auth \u0301 ZXQ9W8E7R6T5', 'auth   [redacted]'],
		['auth \u2014 ZXQ9W8E7R6T5', 'auth - [redacted]'],
		['auth \ufe13 ZXQ9W8E7R6T5', 'auth : [redacted]'],
		['auth \ufe59 ZXQ9W8E7R6T5', 'auth ( [redacted]'],
		['auth \u2039 ZXQ9W8E7R6T5', 'auth [redacted]'],
		['media\ufe0f id=ZXQ9W8E7R6T5', 'media  id=[redacted]'],
		['media i\u0301d=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['\uff4d\uff45\uff44\uff49\uff41 \uff49\uff44=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['media \u0456d=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['api key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['direct path: ZXQ9W8E7R6T5', 'directpath: [redacted]'],
		['meta hmac=ZXQ9W8E7R6T5', 'metahmac=[redacted]'],
		['\u1d00uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['t\u0585ken ZXQ9W8E7R6T5', 'token [redacted]'],
		['\u13aauth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['au%ef%b8%8fth=ZXQ9W8E7R6T5', 'au th=[redacted]'],
		['to\u212aen=ZXQ9W8E7R6T5', 'token=[redacted]'],
		['api/key=ZXQ9W8E7R6T5', 'api/key=[redacted]'],
		['api|key=ZXQ9W8E7R6T5', 'api|key=[redacted]'],
		['api - key=ZXQ9W8E7R6T5', 'api - key=[redacted]'],
		['api %20 key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['api"" key=ZXQ9W8E7R6T5', 'api"" key=[redacted]'],
		['api "key"=ZXQ9W8E7R6T5', 'api "key"=[redacted]'],
		['"api" key=ZXQ9W8E7R6T5', '"api" key=[redacted]'],
		['xapi key=ZXQ9W8E7R6T5', '[redacted]'],
		['api keys=ZXQ9W8E7R6T5', '[redacted]'],
		['direct/path: ZXQ9W8E7R6T5', 'direct/path: [redacted]'],
		['meta|hmac=ZXQ9W8E7R6T5', 'meta|hmac=[redacted]'],
		['media ids=ZXQ9W8E7R6T5', '[redacted]'],
		['token api|key ZXQ9W8E7R6T5', 'token [redacted]'],
		['token api key ZXQ9W8E7R6T5', 'token [redacted]'],
		['auth % ZXQ9W8E7R6T5', 'auth % [redacted]'],
		['auth%ZXQ9W8E7R6T5', 'auth%[redacted]'],
		['auth%=ZXQ9W8E7R6T5', 'auth%=[redacted]'],
		['auth %25 ZXQ9W8E7R6T5', 'auth   [redacted]'],
		['auth%25ZXQ9W8E7R6T5', 'auth [redacted]'],
		['api%25key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['\u0299earer ZXQ9W8E7R6T5', 'bearer [redacted]'],
		['\ua731ecret=ZXQ9W8E7R6T5', 'secret=[redacted]'],
		['\u0570andle=ZXQ9W8E7R6T5', 'handle=[redacted]'],
		['\u13bbandle=ZXQ9W8E7R6T5', 'handle=[redacted]'],
		['\u03b4irect-path=ZXQ9W8E7R6T5', 'direct-path=[redacted]'],
		['\u0431earer ZXQ9W8E7R6T5', 'bearer [redacted]'],
		['\u0127andle=ZXQ9W8E7R6T5', 'handle=[redacted]'],
		['\u{1f1e6}uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['\u{1f150}uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['\u249cuth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['t0ken=ZXQ9W8E7R6T5', 'token=[redacted]'],
		['4uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['@uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['$ecret=ZXQ9W8E7R6T5', 'secret=[redacted]'],
		['auth: t0ken ZXQ9W8E7R6T5', 'auth: [redacted]'],
		['4pi key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['api k3y=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['4pi k3y=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['m3dia id=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['media 1d=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['d1rect p4th: ZXQ9W8E7R6T5', 'directpath: [redacted]'],
		['meta hm@c=ZXQ9W8E7R6T5', 'metahmac=[redacted]'],
		['8earer ZXQ9W8E7R6T5', 'bearer [redacted]'],
		['di6est ZXQ9W8E7R6T5', 'digest [redacted]'],
		['auth: 8earer ZXQ9W8E7R6T5', 'auth: [redacted]'],
		['%61uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['au%74h=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['%2561uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['%61pi key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['api %6bey=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['auth: %62earer ZXQ9W8E7R6T5', 'auth: [redacted]'],
		['&#97;uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['&#x61;uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['auth&#61;ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['auth&equals;ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['media&#32;id=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['&amp;#97;uth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['foo=bar', 'foo=bar'],
		['route66=ZXQ9W8E7R6T5', 'route66=ZXQ9W8E7R6T5']
	])('redacts the mark/fold credential in %s exactly', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)

		expect(error.output.statusCode).toBe(413)
		expect(requestedUrls).toHaveLength(1)
		expect(error.data.reason).toBe(expected)
	})

	it('refuses a Kelvin-sign custom host instead of canonicalizing it', async () => {
		serve(() => ok())

		const error = await makeUpload(
			async () => conn('auth', 'server.example.com'),
			[{ hostname: '\u212aelvin.example.com', maxContentLengthBytes: 1024 }]
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})

	it('keeps the parent logger when child() returns a non-logger', () => {
		const warns: string[] = []
		const parent = createLogger(warns)
		parent.child = () => 42 as never

		safeUploadLogger(parent)?.child({})?.warn({}, 'kept')

		expect(warns).toEqual(['kept'])
		expect(safeUploadLogger(42 as never)).toBeUndefined()
	})

	it('keeps the parent logger and swallows an asynchronously rejecting child()', async () => {
		const warns: string[] = []
		const parent = createLogger(warns)
		parent.child = (async () => {
			throw new Error('child boom')
		}) as never
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			safeUploadLogger(parent)?.child({})?.warn({}, 'kept')
			await new Promise(resolve => setTimeout(resolve, 10))
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}

		expect(warns).toEqual(['kept'])
		expect(unhandled).toEqual([])
	})

	it('keeps the parent logger when child() returns a partial logger without warn', () => {
		const warns: string[] = []
		const parent = createLogger(warns)
		parent.child = (() => ({ trace: () => {} })) as never

		safeUploadLogger(parent)?.child({})?.warn({}, 'kept')

		expect(warns).toEqual(['kept'])
	})
	it('does not reclassify a Node agent whose dispatch getter mutates', async () => {
		serve(() => ok())
		let reads = 0
		const agent = new https.Agent()
		Object.defineProperty(agent, 'dispatch', {
			get: () => {
				reads += 1
				return reads === 1 ? undefined : () => {}
			}
		})
		const error = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			options: { agent }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' }).catch(e => e)

		// the Node transport refuses the non-routable test host; it must
		// not resolve through the dispatcher branch instead
		expect(error).toBeInstanceOf(Boom)
	})

	it('maps a throwing upload params getter to a Boom, not raw', async () => {
		const params = { url: 'https://one.example.com/upload', filePath: tempFilePath }
		Object.defineProperty(params, 'headers', {
			get: () => {
				throw new Error('headers boom ZXQ9W8E7R6T5')
			}
		})
		const error = await uploadWithNodeHttp(params as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(JSON.stringify(error.data ?? {})).not.toContain('ZXQ9W8E7R6T5')
	})

	it('refuses a non-string file path even when the size is given', async () => {
		const error = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: 42,
			fileSize: 3
		} as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it('swallows a rejecting thenable logger that carries methods', async () => {
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			const thenable = Promise.reject(new Error('logger boom')) as Promise<never> & Record<string, unknown>
			thenable.warn = () => {}

			thenable.trace = () => {}

			safeUploadLogger(thenable as never)
			await new Promise(resolve => setTimeout(resolve, 10))
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}

		expect(unhandled).toEqual([])
	})

	it('maps a throwing waUpload options getter to a Boom, not raw', async () => {
		serve(() => ok())
		const opts = { fileEncSha256B64: 'abc' }
		Object.defineProperty(opts, 'mediaType', {
			get: () => {
				throw new Error('mediaType boom ZXQ9W8E7R6T5')
			}
		})
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, opts as never).catch(
			e => e
		)

		expect(error).toBeInstanceOf(Boom)
		expect(JSON.stringify(error.data ?? {})).not.toContain('ZXQ9W8E7R6T5')
	})

	it('refuses a lone-surrogate auth from the media connection, not a raw URIError', async () => {
		serve(() => ok())
		const error = await upload(async () => conn('\ud800', 'one.example.com')).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(502)
		expect(requestedUrls).toEqual([])
	})

	it('refuses a lone-surrogate fileEncSha256B64, not a raw URIError', async () => {
		serve(() => ok())
		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: '\ud800',
			mediaType: 'image'
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toEqual([])
	})

	it('reports a NUL direct file path without the path when the size is given', async () => {
		const error = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: 'a\0secret-path',
			headers: {},
			fileSize: 3
		}).catch(e => e)

		expect(error.message).toBe('Media upload file is not readable')
		expect(error.message).not.toContain('secret-path')
		expect(error.code).toBe('ERR_INVALID_ARG_VALUE')
	})

	it.each([Number.NaN, -1, 1.5, '2'])('refuses a malformed redirectCount %s', async redirectCount => {
		const error = await uploadWithNodeHttp(
			{ url: 'https://one.example.com/upload', filePath: tempFilePath, headers: {} },
			redirectCount as never
		).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it('bounds a Node upload queued in its agent before a socket is assigned', async () => {
		const hits: string[] = []
		let releaseFirst: (() => void) | undefined
		const server = http.createServer((req, res) => {
			hits.push(req.url!)
			req.resume()
			if (req.url === '/first') {
				releaseFirst = () => res.end('{}')
			} else {
				res.end(JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' }))
			}
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const port = (server.address() as net.AddressInfo).port
		const agent = new http.Agent({ maxSockets: 1 })
		try {
			const first = uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/first`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 0,
				agent: agent as never
			})
			for (let i = 0; i < 200 && !hits.length; i++) {
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			const started = Date.now()
			const error = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/second`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 200,
				agent: agent as never
			}).catch(e => e)

			expect(error.message).toContain('Upload timeout')
			expect(Date.now() - started).toBeLessThan(1500)
			releaseFirst?.()
			await first
			// the late socket must not start the timed-out upload
			await new Promise(resolve => setTimeout(resolve, 50))
			expect(hits).toEqual(['/first'])
			const third = await uploadWithNodeHttp({
				url: `http://127.0.0.1:${port}/third`,
				filePath: tempFilePath,
				headers: {},
				timeoutMs: 2000,
				agent: agent as never
			})
			expect(third?.direct_path).toBe('/media')
		} finally {
			agent.destroy()
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('cancels a fetch download error body instead of leaving it open', async () => {
		let cancels = 0
		globalThis.fetch = async () =>
			({
				ok: false,
				status: 404,
				headers: new Headers(),
				body: {
					cancel: async () => {
						cancels++
					}
				}
			}) as never
		const error = await getHttpStream('https://example.com/media').catch(e => e)

		expect(error.output.statusCode).toBe(404)
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(cancels).toBe(1)
	})

	it('does not let a rejecting download redirect cancel mask the redirect', async () => {
		let calls = 0
		globalThis.fetch = async () => {
			calls++
			if (calls === 1) {
				return {
					ok: false,
					status: 302,
					headers: new Headers({ location: 'https://example.com/end' }),
					body: {
						cancel: async () => {
							throw new Error('cancel boom')
						}
					}
				} as never
			}

			return new Response('bytes', { status: 200 })
		}

		const stream = await getHttpStream('https://example.com/start', {
			isAllowedRedirect: () => true
		})
		const chunks: Buffer[] = []
		for await (const chunk of stream) {
			chunks.push(chunk as Buffer)
		}

		expect(Buffer.concat(chunks).toString()).toBe('bytes')
	})

	it('maps a malformed getStream source to a Boom, not raw', async () => {
		const error = await getStream({} as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
	})

	it('reports a missing getStream file without its local path', async () => {
		const { stream } = await getStream({ url: '/tmp/nope-secret-path-xyz' })
		const error = await new Promise<Error>(resolve => stream.once('error', resolve))

		expect(error.message).toBe('Media upload file is not readable')
		expect(error.message).not.toContain('nope-secret-path')
		expect((error as Error & { code?: string }).code).toBe('ENOENT')
	})

	it.each([
		'https://../x',
		'https://./x',
		'https://.example.com/x',
		'https://example..com/x',
		'https://example.com../x'
	])('refuses an empty-label host in %s', url => {
		expect(isUsableUploadUrl(url)).toBe(false)
	})

	it.each(['https://example.com./x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x'])(
		'keeps a usable host in %s',
		url => {
			expect(isUsableUploadUrl(url)).toBe(true)
		}
	)

	it.each(['.whatsapp.net', '..whatsapp.net', 'a..whatsapp.net', 'user@a.whatsapp.net', 'a.whatsapp.net.'])(
		'does not trust the empty-label WhatsApp host %s',
		host => {
			expect(isWhatsAppMediaHost(host)).toBe(false)
		}
	)

	it('trusts a plain WhatsApp media host', () => {
		expect(isWhatsAppMediaHost('mmg.whatsapp.net')).toBe(true)
		expect(isWhatsAppMediaHost('a.whatsapp.net')).toBe(false)
	})

	it.each([
		'user@evil.example',
		'user:pass@evil.example',
		'evil.example:0',
		'evil.example/path',
		'evil.example?x=1',
		'evil.example#frag',
		'..',
		'.example.com',
		'example..com'
	])('refuses the injected media host %s', host => {
		expect(() => getUrlFromDirectPath('/v/t62/file.enc', host)).toThrow('Invalid media URL')
	})

	it('canonicalizes a media host authority', () => {
		expect(getUrlFromDirectPath('/v/t62/file.enc', 'MMG.WhatsApp.Net.:443')).toBe(
			'https://mmg.whatsapp.net/v/t62/file.enc'
		)
		expect(getUrlFromDirectPath('/v/t62/file.enc', '127.0.0.1:8443')).toBe('https://127.0.0.1:8443/v/t62/file.enc')
	})

	it('refuses a userinfo download URL before fetch is called', async () => {
		let calls = 0
		globalThis.fetch = async () => {
			calls++
			return new Response('bytes')
		}

		const error = await getHttpStream('https://user:secret-token@example.com/media').catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
		expect(calls).toBe(0)
	})

	it('refuses a download redirect to userinfo without an allowlist', async () => {
		let calls = 0
		globalThis.fetch = async () => {
			calls++
			return new Response(null, {
				status: 302,
				headers: { location: 'https://user:secret-token@example.com/media' }
			})
		}

		const error = await getHttpStream('https://example.com/start').catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
		expect(calls).toBe(1)
	})

	it('reports a download failure by host only, without the query auth', async () => {
		globalThis.fetch = async () => new Response('no', { status: 404 })
		const error = await getHttpStream('https://example.com/media?auth=secret-token').catch(e => e)

		expect(error.output.statusCode).toBe(404)
		expect(error.message).toBe('Failed to fetch stream')
		expect(error.data).toEqual({ url: 'example.com', status: 404 })
		expect(JSON.stringify(error.data)).not.toContain('secret-token')
	})

	it('maps a throwing download option getter to a Boom, not raw', async () => {
		const options = {}
		Object.defineProperty(options, 'headers', {
			get: () => {
				throw new Error('headers boom secret-token')
			}
		})
		const error = await getHttpStream('https://example.com/media', options as never).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it('writes the raw upload file owner-only', async () => {
		const result = await getRawMediaUploadData({ stream: Readable.from([Buffer.from('plain')]) }, 'image')
		try {
			expect(fs.statSync(result.filePath).mode & 0o777).toBe(0o600)
			expect(fs.readFileSync(result.filePath, 'utf8')).toBe('plain')
		} finally {
			fs.unlinkSync(result.filePath)
		}
	})

	it('classifies a direct Node success-body error instead of rethrowing it raw', async () => {
		class EvilAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const message = new http.IncomingMessage(new net.Socket())
				message.statusCode = 200
				message.headers = {}
				queueMicrotask(() => req.emit('response', message))
				queueMicrotask(() => {
					const failure = new Error('auth=secret-token') as Error & { code?: string }
					failure.code = 'ENOENT'
					message.destroy(failure)
				})
			}
		}

		const error = await uploadWithNodeHttp({
			url: 'http://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			agent: new EvilAgent() as never
		}).catch(e => e)

		expect(error.message).not.toContain('secret-token')
		expect(error.code).toBe('ENOENT')
	})

	it('bounds a Node upload whose socket never finishes connecting', async () => {
		class StuckAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const socket = new net.Socket()
				Object.defineProperty(socket, 'connecting', { value: true })
				queueMicrotask(() => req.emit('socket', socket))
			}
		}

		const started = Date.now()
		const error = await uploadWithNodeHttp({
			url: 'http://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			timeoutMs: 200,
			agent: new StuckAgent() as never
		}).catch(e => e)

		expect(error.message).toContain('Upload timeout')
		expect(Date.now() - started).toBeLessThan(1500)
	})

	it('does not kill a progressing upload on a pooled socket', async () => {
		class PooledAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const socket = new net.Socket()
				Object.defineProperty(socket, 'connecting', { value: false })
				queueMicrotask(() => req.emit('socket', socket))
				setTimeout(() => {
					const message = new http.IncomingMessage(new net.Socket())
					message.statusCode = 200
					message.headers = {}
					req.emit('response', message)
					message.push('{"url":"https://example.com/media","direct_path":"/media"}')
					message.push(null)
				}, 300)
			}
		}

		const result = await uploadWithNodeHttp({
			url: 'http://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			timeoutMs: 200,
			agent: new PooledAgent() as never
		})

		expect(result?.direct_path).toBe('/media')
	})

	it.each([
		['api%3d keyZXQ9W8E7R6T5', '[redacted]'],
		['api%3a keyZXQ9W8E7R6T5', '[redacted]'],
		['api&#61; keyZXQ9W8E7R6T5', '[redacted]'],
		['api&colon; keyZXQ9W8E7R6T5', '[redacted]'],
		['api\uff1d keyZXQ9W8E7R6T5', '[redacted]'],
		['media%3d idZXQ9W8E7R6T5', '[redacted]'],
		['direct: pathZXQ9W8E7R6T5', '[redacted]'],
		['api=keyZXQ9W8E7R6T5', '[redacted]'],
		['api/keyZXQ9W8E7R6T5', '[redacted]'],
		['api k\uff45yZXQ9W8E7R6T5', '[redacted]'],
		['api %6beyZXQ9W8E7R6T5', '[redacted]'],
		['api k3yZXQ9W8E7R6T5', '[redacted]'],
		['media \u0456dZXQ9W8E7R6T5', '[redacted]'],
		['media 1dZXQ9W8E7R6T5', '[redacted]'],
		['direct p\uff41thZXQ9W8E7R6T5', '[redacted]'],
		['meta hm@cZXQ9W8E7R6T5', '[redacted]'],
		['\u03f2ookie: a=ZXQ9W8E7R6T5', 'cookie: [redacted]'],
		['se\u03f2ret=ZXQ9W8E7R6T5', 'secret=[redacted]'],
		['ap\u0439 key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['media \u0439d=ZXQ9W8E7R6T5', 'media id=[redacted]'],
		['api= key', 'api= key'],
		['keyboard', 'keyboard'],
		['identity', 'identity']
	])('redacts the round-31 compound spelling in %s exactly', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe(expected)
	})

	it.each([201, 206, 299])('accepts a fetch %s answer carrying a valid upload result', async status => {
		const refreshes: boolean[] = []
		serve(() => Response.json({ url: 'https://example.com/media', direct_path: '/media' }, { status }))
		const result = await upload(async force => {
			refreshes.push(force)
			return conn('auth', 'one.example.com')
		})
		expect(result.directPath).toBe('/media')
		expect(requestedUrls).toHaveLength(1)
		expect(refreshes).toEqual([false])
	})

	it.each([99, 100, 101])('stops at once on a fetch %s status', async status => {
		serve(() => new Response('{}', { status: status < 200 ? 200 : status }))
		// a custom fetch may report a status the platform Response refuses
		globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
			requestedUrls.push(String(input))
			return { status, headers: new Headers(), body: null, text: async () => '{}' } as never
		}

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		expect(error.data.status).toBe(status)
		expect(requestedUrls).toHaveLength(1)
	})

	it('drops proxy-authorization on a cross-origin fetch redirect', async () => {
		const seen: Headers[] = []
		serve((_url, call, init) => {
			seen.push(new Headers(init?.headers))
			return call === 1
				? new Response(null, { status: 302, headers: { location: 'https://two.example.com/media' } })
				: ok()
		})
		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			options: { headers: { 'proxy-authorization': 'Basic abc', authorization: 'Bearer x', 'x-keep': 'yes' } }
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		expect(result.directPath).toBe('/media')
		expect(seen[1]?.get('proxy-authorization')).toBeNull()
		expect(seen[1]?.get('authorization')).toBeNull()
		expect(seen[1]?.get('x-keep')).toBe('yes')
	})

	it('caps the sanitized reason at exactly 200 characters', async () => {
		serve(() => Response.json({ error: 'x'.repeat(500) }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toHaveLength(200)
	})

	it.each([
		['au\n th=ZXQ9W8E7R6T5 end', 'au  th=[redacted] end'],
		['au \nth=ZXQ9W8E7R6T5 end', 'au  th=[redacted] end'],
		['cook\n ie: a=ZXQ9W8E7R6T5 end', 'cook  ie: [redacted]'],
		['au"" th=ZXQ9W8E7R6T5 end', 'au"" th=[redacted] end'],
		['ap\n i key=ZXQ9W8E7R6T5 end', 'ap  i key=[redacted] end'],
		['au%01 th=ZXQ9W8E7R6T5 end', 'au%01 th=[redacted] end'],
		['au %01th=ZXQ9W8E7R6T5 end', 'au %01th=[redacted] end'],
		['(a)uth=ZXQ9W8E7R6T5 end', 'auth=[redacted] end'],
		['a(u)th=ZXQ9W8E7R6T5 end', 'auth=[redacted] end'],
		['(c)ookie: a=ZXQ9W8E7R6T5 end', 'cookie: [redacted]'],
		['\uff08a\uff09uth=ZXQ9W8E7R6T5 end', 'auth=[redacted] end'],
		['%26%2397%3buth=ZXQ9W8E7R6T5 end', 'auth=[redacted] end'],
		['%26%2399%3bookie: a=ZXQ9W8E7R6T5 end', 'cookie: [redacted]'],
		['au th=ZXQ9W8E7R6T5 end', 'au th=ZXQ9W8E7R6T5 end'],
		['med ia id=ZXQ9W8E7R6T5 end', 'med ia id=ZXQ9W8E7R6T5 end'],
		['%26aopf%3buth=ZXQ9W8E7R6T5 end', '%26aopf%3buth=ZXQ9W8E7R6T5 end'],
		['(see) the notes end', '(see) the notes end'],
		['keys=hello world', 'keys=hello world'],
		['foo \n bar=baz end', 'foo   bar=baz end']
	])('redacts the joiner, parenthesized and layered-entity spelling in %s exactly', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe(expected)
	})

	it('keeps next-line prose after a header reason instead of sanitizing it twice', async () => {
		serve(() => Response.json({ error: 'cookie: a=ZXQ9W8E7R6T5\nthe server refused this file' }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe('cookie: [redacted] the server refused this file')
	})

	it('accepts a BOM success body and recovers a BOM error reason', async () => {
		serve(
			(_url, call) =>
				new Response(
					'\ufeff' +
						(call === 1
							? JSON.stringify({ error: 'plain refusal' })
							: JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' })),
					{ status: call === 1 ? 413 : 200, headers: { 'content-type': 'application/json' } }
				)
		)
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe('plain refusal')
		const result = await upload(async () => conn('auth', 'one.example.com'))
		expect(result.directPath).toBe('/media')
	})

	it('does not split a surrogate pair at the reason cap', async () => {
		serve(() => Response.json({ error: 'a'.repeat(199) + '\u{1f600}' + 'tail' }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe('a'.repeat(199))
	})

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '10', null, { valueOf: () => 10 }])(
		'refuses an invalid encryptedStream maxContentLength %j without coercing it',
		async maxContentLength => {
			const error = await encryptedStream({ url: 'https://example.com/x.jpg' }, 'image', {
				opts: { maxContentLength } as never
			}).catch(e => e)
			expect(error).toBeInstanceOf(Boom)
			expect(error.output.statusCode).toBe(400)
		}
	)

	it('reports an exceeded encryptedStream cap without echoing the media', async () => {
		serve(() => new Response('0123456789'))
		const error = await encryptedStream({ url: 'https://example.com/x.jpg?auth=ZXQ9W8E7R6T5' }, 'image', {
			opts: { maxContentLength: 4 }
		} as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(413)
		expect(error.data).toEqual({ type: 'remote' })
		expect(JSON.stringify(error.data)).not.toContain('ZXQ9W8E7R6T5')
	})

	it('creates encrypted and original temporary files owner-only', async () => {
		const result = await encryptedStream(Buffer.from('plain media'), 'image', { saveOriginalFileIfRequired: true })
		try {
			for (const filePath of [result.encFilePath, result.originalFilePath!]) {
				expect((await fs.promises.stat(filePath)).mode & 0o777).toBe(0o600)
			}
		} finally {
			await fs.promises.unlink(result.encFilePath).catch(() => {})
			if (result.originalFilePath) {
				await fs.promises.unlink(result.originalFilePath).catch(() => {})
			}
		}
	})

	it('maps throwing download message and option getters to a Boom, not raw', async () => {
		const message = { mediaKey: Buffer.alloc(32) }
		Object.defineProperty(message, 'directPath', {
			get: () => {
				throw new Error('directPath secret-token')
			}
		})
		const messageError = await downloadContentFromMessage(message as never, 'image', {}).catch(e => e)
		expect(messageError).toBeInstanceOf(Boom)
		expect(messageError.output.statusCode).toBe(400)
		expect(messageError.message).not.toContain('secret-token')

		const opts = {}
		Object.defineProperty(opts, 'host', {
			get: () => {
				throw new Error('host secret-token')
			}
		})
		const optsError = await downloadContentFromMessage(
			{ mediaKey: Buffer.alloc(32), directPath: '/v/x.enc' },
			'image',
			opts as never
		).catch(e => e)
		expect(optsError).toBeInstanceOf(Boom)
		expect(optsError.output.statusCode).toBe(400)
		expect(optsError.message).not.toContain('secret-token')
	})

	it('does not restore credential headers on a dispatcher redirect back to the first origin', async () => {
		const seen: Record<string, string>[] = []
		let call = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { headers: Record<string, string>; body?: Readable }) => {
				call++
				seen.push(options.headers)
				options.body?.resume()
				if (call === 1) {
					return {
						statusCode: 302,
						headers: { location: 'https://two.example.com/upload' },
						body: Readable.from(['{}'])
					}
				}

				if (call === 2) {
					return {
						statusCode: 302,
						headers: { location: 'https://one.example.com/upload' },
						body: Readable.from(['{}'])
					}
				}

				return {
					statusCode: 200,
					headers: {},
					body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
				}
			}
		}
		const result = await makeUpload(async () => conn('auth', 'one.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent'],
			options: {
				headers: { authorization: 'Bearer x', cookie: 'a=b', 'proxy-authorization': 'Basic x', 'x-keep': 'yes' }
			}
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		expect(result.directPath).toBe('/media')
		const credentialPresence = seen.map(headers =>
			['authorization', 'cookie', 'proxy-authorization'].map(name =>
				Object.keys(headers).some(key => key.toLowerCase() === name)
			)
		)
		expect(credentialPresence).toEqual([
			[true, true, true],
			[false, false, false],
			[false, false, false]
		])
		expect(seen.every(headers => Object.values(headers).includes('yes'))).toBe(true)
	})

	it('stops a dispatcher redirect chain at the limit and tries the next host', async () => {
		let calls = 0
		const dispatcher = {
			dispatch: () => {},
			request: async (options: { origin: string; body?: Readable }) => {
				calls++
				options.body?.resume()
				return options.origin.includes('one.example.com')
					? { statusCode: 302, headers: { location: 'https://one.example.com/again' }, body: Readable.from(['{}']) }
					: {
							statusCode: 200,
							headers: {},
							body: Readable.from(['{"url":"https://example.com/media","direct_path":"/media"}'])
						}
			}
		}
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
		const result = makeUpload(async () => conn('auth', 'one.example.com', 'two.example.com'), [], [], {
			fetchAgent: dispatcher as unknown as SocketConfig['fetchAgent']
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })
		await advanceUploadTimers(1000)
		await expect(result).resolves.toMatchObject({ directPath: '/media' })
		expect(calls).toBe(7)
	})

	it.each([
		['x\u0430uth: ZXQ9W8E7R6T5', '[redacted]'],
		['\u0430uthx ZXQ9W8E7R6T5', '[redacted]'],
		['auth: x\u0441ookie: a=ZXQ9W8E7R6T5', 'auth: [redacted]'],
		['x%61uth: ZXQ9W8E7R6T5', '[redacted]'],
		['x&#97;uth: ZXQ9W8E7R6T5', '[redacted]'],
		['x(a)uth: ZXQ9W8E7R6T5', '[redacted]'],
		['\uff58\uff41\uff55\uff54\uff48: ZXQ9W8E7R6T5', '[redacted]'],
		['x\u00e1uth: ZXQ9W8E7R6T5', '[redacted]'],
		['x\u0430pi key=ZXQ9W8E7R6T5', '[redacted]'],
		['x4pi key=ZXQ9W8E7R6T5', '[redacted]'],
		['x%61pi key=ZXQ9W8E7R6T5', '[redacted]'],
		['\u0430pix key=ZXQ9W8E7R6T5', 'apix key=[redacted]'],
		['apix key=ZXQ9W8E7R6T5', 'apix key=[redacted]'],
		['directx path: ZXQ9W8E7R6T5', 'directx path: [redacted]'],
		['mediax id=ZXQ9W8E7R6T5', 'mediax id=[redacted]'],
		['metax hmac=ZXQ9W8E7R6T5', 'metax hmac=[redacted]'],
		['api k\u0435yx ZXQ9W8E7R6T5', '[redacted]'],
		['api k3yx ZXQ9W8E7R6T5', '[redacted]'],
		['a%3dpi key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['a%3duth=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		["au'th=ZXQ9W8E7R6T5", 'auth=[redacted]'],
		['au"th=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['au%27th=ZXQ9W8E7R6T5', 'auth=[redacted]'],
		['identit\u00e9', 'identite'],
		['identit\u00e9: hello', 'identite: hello'],
		['identity: hello', 'identity: hello'],
		["don't l'identit\u00e9", "don't l'identit\u00e9"],
		['api path is /v1', 'api path is /v1'],
		['direct key is here', 'direct key is here'],
		['meta path is here', 'meta path is here'],
		['capital key=hello', 'capital key=hello'],
		['apiculture key=hello', 'apiculture key=hello'],
		['auth: apix key=ZXQ9W8E7R6T5', 'auth: [redacted]'],
		['api k\u0435yx=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		['k\u0435y=ZXQ9W8E7R6T5', 'key=[redacted]'],
		['media identit\u00e9: ZXQ9W8E7R6T5', '[redacted]'],
		['x4uth: ZXQ9W8E7R6T5', '[redacted]'],
		['a&#61;pi key=ZXQ9W8E7R6T5', 'apikey=[redacted]'],
		["au''th=ZXQ9W8E7R6T5", "au''th=[redacted]"]
	])('redacts the glued-name spelling in %s exactly', async (reason, expected) => {
		serve(() => Response.json({ error: reason }, { status: 413 }))
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe(expected)
		expect(error.data.reason).not.toContain('ZXQ9W8E7R6T5')
	})

	it('keeps the glued-name redaction stable on a second pass', async () => {
		for (const reason of ['x\u0430uth: ZXQ9W8E7R6T5', 'a%3dpi key=ZXQ9W8E7R6T5', 'api k3yx ZXQ9W8E7R6T5']) {
			serve(() => Response.json({ error: reason }, { status: 413 }))
			const first = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
			serve(() => Response.json({ error: first.data.reason }, { status: 413 }))
			const second = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
			expect(second.data.reason).toBe(first.data.reason)
		}
	})

	it('sanitizes a glued name at the 4096 cap without quadratic cost', async () => {
		serve(() => Response.json({ error: 'x\u0430uth: ' + 'a'.repeat(4080) }, { status: 413 }))
		const started = Date.now()
		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe('[redacted]')
		expect(Date.now() - started).toBeLessThan(1500)
	})

	it('bounds a Node upload assigned a socket stuck in the TLS handshake', async () => {
		let destroys = 0
		class TlsStuckAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				const socket = new net.Socket()
				Object.defineProperty(socket, 'connecting', { value: false })
				Object.defineProperty(socket, 'encrypted', { value: true })
				Object.defineProperty(socket, 'secureConnecting', { value: true })
				const destroy = socket.destroy.bind(socket)
				socket.destroy = (...args: never[]) => {
					destroys++
					return destroy(...args)
				}

				queueMicrotask(() => req.emit('socket', socket))
			}
		}

		const started = Date.now()
		const error = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			timeoutMs: 200,
			agent: new TlsStuckAgent()
		}).catch(e => e)
		expect(error.message).toContain('Upload timeout')
		expect(Date.now() - started).toBeLessThan(1500)
		expect(destroys).toBeGreaterThan(0)
	})

	it('clears the establishment watchdog on secureConnect, not at assignment', async () => {
		class TlsSlowAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				const socket = new net.Socket()
				Object.defineProperty(socket, 'connecting', { value: false })
				Object.defineProperty(socket, 'encrypted', { value: true })
				Object.defineProperty(socket, 'secureConnecting', { value: true })
				queueMicrotask(() => req.emit('socket', socket))
				setTimeout(() => socket.emit('secureConnect'), 300)
				setTimeout(() => {
					const message = new http.IncomingMessage(new net.Socket())
					message.statusCode = 200
					message.headers = {}
					req.emit('response', message)
					message.push('{"url":"https://example.com/media","direct_path":"/media"}')
					message.push(null)
				}, 600)
			}
		}

		const result = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			timeoutMs: 400,
			agent: new TlsSlowAgent()
		})
		expect(result?.direct_path).toBe('/media')
	})

	it('does not kill a progressing upload on a pooled https socket', async () => {
		class PooledHttpsAgent extends https.Agent {
			addRequest(req: http.ClientRequest) {
				const socket = new net.Socket()
				Object.defineProperty(socket, 'connecting', { value: false })
				Object.defineProperty(socket, 'encrypted', { value: true })
				Object.defineProperty(socket, 'secureConnecting', { value: false })
				queueMicrotask(() => req.emit('socket', socket))
				setTimeout(() => {
					const message = new http.IncomingMessage(new net.Socket())
					message.statusCode = 200
					message.headers = {}
					req.emit('response', message)
					message.push('{"url":"https://example.com/media","direct_path":"/media"}')
					message.push(null)
				}, 300)
			}
		}

		const result = await uploadWithNodeHttp({
			url: 'https://one.example.com/upload',
			filePath: tempFilePath,
			headers: {},
			timeoutMs: 200,
			agent: new PooledHttpsAgent()
		})
		expect(result?.direct_path).toBe('/media')
	})

	it('recovers a text-only BOM error reason and success result', async () => {
		let call = 0
		globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
			requestedUrls.push(String(input))
			call++
			return {
				status: call === 1 ? 413 : 200,
				headers: new Headers({ 'content-type': 'application/json' }),
				body: { cancel: async () => {} },
				text: async () =>
					'\ufeff' +
					(call === 1
						? JSON.stringify({ error: 'plain refusal' })
						: JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' }))
			} as never
		}

		const error = await upload(async () => conn('auth', 'one.example.com')).catch(e => e)
		expect(error.data.reason).toBe('plain refusal')
		const result = await upload(async () => conn('auth', 'one.example.com'))
		expect(result.directPath).toBe('/media')
	})

	it.each([Number.NaN, '200', 200.5])('refuses a fetch download status of %s', async status => {
		let cancels = 0
		globalThis.fetch = async () =>
			({
				status,
				headers: new Headers(),
				body: {
					cancel: async () => {
						cancels++
					}
				}
			}) as never
		const error = await getHttpStream('https://example.com/media').catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(502)
		expect(error.data).toEqual({ status: 502 })
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(cancels).toBe(1)
	})

	it.each([204, 205])('returns an empty fetch download stream for a %s carrying a body', async status => {
		let cancels = 0
		globalThis.fetch = async () =>
			({
				status,
				headers: new Headers(),
				body: {
					cancel: async () => {
						cancels++
					}
				}
			}) as never
		const stream = await getHttpStream('https://example.com/media')
		const chunks: Buffer[] = []
		for await (const chunk of stream) {
			chunks.push(chunk as Buffer)
		}

		expect(Buffer.concat(chunks).length).toBe(0)
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(cancels).toBe(1)
		await expect(getHttpStream('https://example.com/media', { requirePartial: true })).rejects.toMatchObject({
			output: { statusCode: 502 }
		})
	})

	it.each(['false', 1, {}])('refuses a non-boolean newsletter option %j without fetching', async newsletter => {
		serve(() => ok())
		let refreshes = 0
		const error = await makeUpload(async () => {
			refreshes++
			return conn('auth', 'one.example.com')
		})(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image', newsletter } as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toEqual([])
		expect(refreshes).toBe(0)
	})

	it.each(['abc', 123, {}])('refuses a non-stream getStream source %j', async stream => {
		const error = await getStream({ stream } as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
	})

	it('reads a getStream URL once instead of re-reading its toString', async () => {
		class MutatingUrl extends URL {
			calls = 0
			override toString() {
				this.calls++
				return this.calls === 1 ? 'https://example.com/media' : 'https://evil.example/media'
			}
		}

		const seen: string[] = []
		globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
			seen.push(String(input))
			return new Response('bytes')
		}

		const { stream } = await getStream({ url: new MutatingUrl('https://example.com/media') })
		const chunks: Buffer[] = []
		for await (const chunk of stream) {
			chunks.push(chunk as Buffer)
		}

		expect(Buffer.concat(chunks).toString()).toBe('bytes')
		expect(seen).toEqual(['https://example.com/media'])
	})

	it('keeps the parent logger when child() answers a promise carrying warn', () => {
		const warns: string[] = []
		const parent = createLogger(warns)
		const child = Promise.resolve({}) as Promise<unknown> & Record<string, unknown>
		child.warn = () => warns.push('child')
		parent.child = (() => child) as never
		safeUploadLogger(parent)?.child({})?.warn({}, 'kept')
		expect(warns).toEqual(['kept'])
	})

	it('captures logger methods and child once instead of re-reading their getters', () => {
		const warns: string[] = []
		const parent = createLogger(warns)
		let warnReads = 0
		Object.defineProperty(parent, 'warn', {
			get: () => {
				warnReads++
				return warnReads === 1 ? (_obj: unknown, msg?: string) => warns.push(String(msg)) : () => warns.push('swapped')
			}
		})
		safeUploadLogger(parent)?.warn({}, 'first')
		expect(warns).toEqual(['first'])

		let childReads = 0
		const childLogger = createLogger(warns)
		Object.defineProperty(parent, 'child', {
			get: () => {
				childReads++
				return childReads === 1 ? () => childLogger : () => 42
			}
		})
		safeUploadLogger(parent)?.child({})?.warn({}, 'child kept')
		expect(warns).toEqual(['first', 'child kept'])
	})

	it('counts, hashes and writes raw upload chunks as bytes', async () => {
		const source = Readable.from([
			'h\u00e9llo',
			new Uint16Array([0x4241]),
			new DataView(new Uint8Array([0x43]).buffer),
			new Uint8Array([0x44]).buffer
		] as never[])
		const result = await getRawMediaUploadData({ stream: source }, 'image')
		try {
			expect(result.fileLength).toBe(10)
			expect(fs.readFileSync(result.filePath, 'utf8')).toBe('h\u00e9lloABCD')
		} finally {
			fs.unlinkSync(result.filePath)
		}
	})

	it.each([
		{ startByte: '5' },
		{ startByte: Number.NaN },
		{ startByte: -1 },
		{ endByte: '5' },
		{ endByte: Number.NaN },
		{ endByte: -1 },
		{
			startByte: {
				valueOf: () => {
					throw new Error('valueOf boom')
				}
			}
		}
	])('refuses invalid download byte options %j on both paths without fetching', async opts => {
		serve(() => new Response('bytes'))
		const keys = { cipherKey: Buffer.alloc(32), iv: Buffer.alloc(16), macKey: Buffer.alloc(32) }
		const encryptedError = await downloadEncryptedContent(
			'https://mmg.whatsapp.net/v/x.enc',
			keys,
			opts as never
		).catch(e => e)
		expect(encryptedError).toBeInstanceOf(Boom)
		expect(encryptedError.message).toBe('Invalid download options')
		const unencryptedError = await downloadContentFromMessage({ directPath: '/v/x.enc' }, 'image', {
			allowUnencrypted: true,
			...opts
		} as never).catch(e => e)
		expect(unencryptedError).toBeInstanceOf(Boom)
		expect(unencryptedError.message).toBe('Invalid download options')
		expect(requestedUrls).toEqual([])
	})

	it.each([300, 305, 499])('stops at once on a boundary %s status', async status => {
		serve(() => new Response('{}', { status }))
		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)
		expect(error.data.status).toBe(status)
		expect(requestedUrls).toHaveLength(1)
	})
})
