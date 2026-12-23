import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import type { MediaConnInfo, SocketConfig } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { getWAUploadToServer, uploadWithNodeHttp } from '../../Utils/messages-media'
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
	const makeUpload = (
		refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>,
		customUploadHosts: SocketConfig['customUploadHosts'] = [],
		warns: string[] = [],
		extra: Partial<SocketConfig> = {},
		warnObjects: unknown[] = []
	) => {
		lastWarns = warns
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
			if (lastWarns.length > 0 && (typeof jest.getTimerCount !== 'function' || jest.getTimerCount() > 0)) {
				return
			}

			await new Promise(resolve => setImmediate(resolve))
		}

		throw new Error('backoff timer was never scheduled')
	}

	const advanceUploadTimers = async (ms: number) => {
		let remaining = ms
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
			'a negative token',
			'{"url":"https://example.com/media","direct_path":"/media","fbid":-1234567890123456789}',
			'-1234567890123456789'
		],
		[
			'an exponent token',
			'{"url":"https://example.com/media","direct_path":"/media","fbid":1.2345678901234567e21}',
			'1.2345678901234567e21'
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
		serve((_url, call, init) => {
			inits.push(init)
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
	})

	it('does not follow a 304 with a Location', async () => {
		serve(() => new Response(null, { status: 304, headers: { Location: 'https://two.example.com/upload' } }))

		const error = await upload(async () => conn('auth', 'one.example.com', 'two.example.com')).catch(e => e)

		expect(error.data).toEqual({ status: 304, hostname: 'one.example.com' })
		expect(requestedUrls).toHaveLength(1)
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
				'[::127.0.0.1]',
				'[64:ff9b::127.0.0.1]',
				'[fd00::1]',
				'[fe90::1]',
				'[::]',
				'0.0.0.1',
				'[::ffff:7f00:1]',
				'100.64.1.1',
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
		const error = await result

		expect(error.message).toBe('Media upload failed on all hosts')
		expect(error.output.statusCode).toBe(502)
		expect(requestedUrls).toHaveLength(2)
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

	it('rejects an unknown media type before uploading', async () => {
		serve(() => ok())

		const error = await makeUpload(async () => conn('auth', 'one.example.com'))(tempFilePath, {
			fileEncSha256B64: 'abc',
			mediaType: 'bogus' as 'image'
		}).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(requestedUrls).toHaveLength(0)
	})
})
