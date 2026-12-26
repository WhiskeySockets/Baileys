import { jest } from '@jest/globals'
import { createHash, randomBytes } from 'crypto'
import nodeFs, { promises as fs } from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { getDefaultHighWaterMark, Readable, setDefaultHighWaterMark } from 'stream'
import * as tls from 'tls'
import type { SocketConfig } from '../../Types'
import { canReleaseBytes, releaseBytes } from '../../Utils/media-stream'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { encryptedStream, getWAUploadToServer } from '../../Utils/messages-media'

const logger = {
	level: 'silent',
	child: () => logger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {}
}

const MB = 1024 * 1024
const itOnNode = process.versions.bun ? it.skip : it
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest()

/** How many bytes were freed while `work` ran. Older versions of Node can't, and Bun has no reason to. */
const countReleased = async (work: (soFar: () => number | undefined) => Promise<unknown>) => {
	if (!canReleaseBytes) {
		await work(() => undefined)
		return
	}

	let bytes = 0
	const { transfer } = ArrayBuffer.prototype as ArrayBuffer & { transfer: (length?: number) => ArrayBuffer }
	const spy = jest
		.spyOn(ArrayBuffer.prototype as ArrayBuffer & { transfer: typeof transfer }, 'transfer')
		.mockImplementation(function (this: ArrayBuffer, length?: number) {
			bytes += this.byteLength
			return transfer.call(this, length)
		})
	try {
		await work(() => bytes)
	} finally {
		spy.mockRestore()
	}

	return bytes
}

const expectReleased = (released: number | undefined, from: number, to: number) => {
	if (released === undefined) return
	expect(released).toBeGreaterThanOrEqual(from)
	expect(released).toBeLessThan(to)
}

it('frees only bytes that have their buffer for themselves', () => {
	const pooled = [Buffer.from('first'), Buffer.from('second')]
	pooled.forEach(releaseBytes)
	expect(pooled.map(String)).toEqual(['first', 'second'])

	const whole = Buffer.allocUnsafeSlow(MB)
	releaseBytes(whole.subarray(1))
	expect(whole).toHaveLength(MB)
	releaseBytes(whole)
	expect(whole).toHaveLength(canReleaseBytes ? 0 : MB)
})

describe('uploads', () => {
	// a shared key saves the certificate, but Bun has none
	const PSK = { ciphers: 'PSK+AES128', maxVersion: 'TLSv1.2' as const }
	const key = randomBytes(32)
	let server: https.Server | http.Server
	let agent: https.Agent
	let received: Buffer[]

	const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', chunk => chunks.push(chunk))
		req.on('end', () => {
			received.push(Buffer.concat(chunks))
			res.end(JSON.stringify({ url: 'https://mmg.whatsapp.net/a', direct_path: '/a' }))
		})
	}

	const listen = async (created: https.Server | http.Server) => {
		server = created
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	}

	const send = async (document: Buffer) => {
		const { port } = server.address() as net.AddressInfo
		const upload = getWAUploadToServer(
			{ customUploadHosts: [], fetchAgent: agent, logger, options: {} } as unknown as SocketConfig,
			async () => ({
				auth: 'auth',
				ttl: 60,
				fetchDate: new Date(),
				hosts: [{ hostname: `127.0.0.1:${port}`, maxContentLengthBytes: 1e9 }]
			})
		)
		const { documentMessage } = await prepareWAMessageMedia({ document, mimetype: 'a/b' }, { upload, logger })
		expect(received.map(sha256)).toEqual([documentMessage!.fileEncSha256])
		return documentMessage!
	}

	beforeEach(() => {
		received = []
	})

	afterEach(async () => {
		agent.destroy()
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
	})

	const listenWithTls = async () => {
		await listen(https.createServer({ ...PSK, pskCallback: () => key }, answer))
		agent = new https.Agent({
			...PSK,
			keepAlive: true,
			pskCallback: () => ({ psk: key, identity: 'test' }),
			checkServerIdentity: () => undefined
		})
	}

	itOnNode('frees the copy, the encrypted parts and the parts of the file, but not the Buffer of the app', async () => {
		await listenWithTls()
		const document = randomBytes(3 * MB + 10)
		const hash = sha256(document)
		let message: Awaited<ReturnType<typeof send>>
		const released = await countReleased(async () => {
			message = await send(document)
		})
		expect(sha256(document)).toEqual(hash)
		expect(message!.fileSha256).toEqual(hash)
		// the last answer can arrive before the last parts are reported as sent
		expectReleased(released, 8.5 * MB, 9.1 * MB)
	})

	type Write = (data: Uint8Array | string, ...rest: never[]) => boolean

	/** Wraps `write` of a request or socket as tools that record requests do. */
	const record = (target: { write: Write }, seen: Uint8Array[]) => {
		const { write } = target
		target.write = function (this: unknown, data, ...rest) {
			if (typeof data !== 'string') seen.push(data)
			return write.call(this, data, ...rest)
		}
	}

	itOnNode.each([
		[
			'the socket',
			(seen: Uint8Array[]) => {
				const { createConnection } = agent as unknown as { createConnection: (...args: unknown[]) => tls.TLSSocket }
				Object.assign(agent, {
					createConnection: (...args: unknown[]) => {
						const socket = createConnection.apply(agent, args)
						record(socket as { write: Write }, seen)
						return socket
					}
				})
			}
		],
		['every socket', (seen: Uint8Array[]) => record(net.Socket.prototype as { write: Write }, seen)],
		['every request', (seen: Uint8Array[]) => record(http.ClientRequest.prototype as { write: Write }, seen)]
	])('leaves the parts of the file alone when something else sees them: a wrapper of %s', async (_, wrap) => {
		await listenWithTls()
		const seen: Uint8Array[] = []
		wrap(seen)
		try {
			const released = await countReleased(() => send(randomBytes(3 * MB)))
			expectReleased(released, 6 * MB, 6.1 * MB)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(sha256(Buffer.concat(seen))).toEqual(sha256(received[0]!))
		} finally {
			// both only inherit it
			delete (net.Socket.prototype as { write?: Write }).write
			delete (http.ClientRequest.prototype as { write?: Write }).write
		}
	})

	itOnNode(
		'reads the file no faster than the connection takes it, and leaves the connection open for the next',
		async () => {
			await listenWithTls()
			let connections = 0
			server.on('secureConnection', () => connections++)
			server.prependListener('request', (req: http.IncomingMessage) => {
				req.pause()
				setTimeout(() => req.resume(), 100)
			})
			let waiting = 0
			const { write } = http.OutgoingMessage.prototype
			const spy = jest.spyOn(http.OutgoingMessage.prototype, 'write').mockImplementation(function (
				this: http.OutgoingMessage,
				...args: unknown[]
			) {
				const more = write.apply(this, args as never)
				waiting = Math.max(waiting, this.writableLength)
				return more
			})
			try {
				await send(randomBytes(24 * MB))
			} finally {
				spy.mockRestore()
			}

			expect(waiting).toBeGreaterThan(0)
			expect(waiting).toBeLessThan(MB)
			await new Promise(resolve => setImmediate(resolve))
			received = []
			await send(randomBytes(3 * MB))
			expect(connections).toBe(1)
		}
	)

	it('leaves them alone when the agent opens connections of its own', async () => {
		await listen(http.createServer(answer))
		agent = new https.Agent()
		const { port } = server.address() as net.AddressInfo
		Object.assign(agent, { createConnection: () => net.connect(port, '127.0.0.1') })
		const released = await countReleased(() => send(randomBytes(3 * MB)))
		expectReleased(released, 6 * MB, 6.1 * MB)
	})
})

it('writes both files completely before it frees the copy, and does not free a copy of the caller', async () => {
	const media = randomBytes(2 * MB + 100)
	const hash = sha256(media)
	for (const isPrivateCopy of [false, true]) {
		const { encFilePath, originalFilePath, fileEncSha256 } = await encryptedStream(media, 'document', {
			saveOriginalFileIfRequired: true,
			isPrivateCopy
		})
		const files = await Promise.all([encFilePath, originalFilePath!].map(path => fs.readFile(path)))
		await Promise.all([encFilePath, originalFilePath!].map(path => fs.unlink(path)))
		expect(files.map(sha256)).toEqual([fileEncSha256, hash])
		expect(sha256(media)).toEqual(hash)
	}
})

itOnNode.each([
	['a Buffer', [2 * MB + 100]],
	['a stream, with a small end that waits while more small parts come', [MB + 10, 10, 10, 10]]
])('frees the copy only when a slow disk has taken all of it: %s', async (_, sizes) => {
	const parts = sizes.map(size => randomBytes(size))
	const media = Buffer.concat(parts)
	const { write } = nodeFs
	let slowWrites = 0
	const spy = jest.spyOn(nodeFs, 'write').mockImplementation(((...args: Parameters<typeof write>) => {
		slowWrites++
		setTimeout(() => write(...args), 5)
	}) as typeof write)
	let result: Awaited<ReturnType<typeof encryptedStream>>
	try {
		result = await encryptedStream(sizes.length === 1 ? media : { stream: Readable.from(parts) }, 'document', {
			saveOriginalFileIfRequired: true
		})
	} finally {
		spy.mockRestore()
	}

	expect(slowWrites).toBeGreaterThan(1)
	const paths = [result.encFilePath, result.originalFilePath!]
	const files = await Promise.all(paths.map(path => fs.readFile(path)))
	await Promise.all(paths.map(path => fs.unlink(path)))
	expect(files.map(sha256)).toEqual([result.fileEncSha256, sha256(media)])
})

it.each([false, true])('does not keep the copies of a whole stream, original file: %s', async saveOriginal => {
	const chunks = Array.from({ length: 4 }, () => randomBytes(2 * MB))
	const hash = sha256(Buffer.concat(chunks))
	let beforeLast: number | undefined
	await countReleased(async soFar => {
		function* parts() {
			yield* chunks.slice(0, 3)
			beforeLast = soFar()
			yield chunks[3]!
		}

		const result = await encryptedStream({ stream: Readable.from(parts(), { highWaterMark: 0 }) }, 'document', {
			saveOriginalFileIfRequired: saveOriginal
		})
		expect(result.fileSha256).toEqual(hash)
		const paths = [result.encFilePath, ...(saveOriginal ? [result.originalFilePath!] : [])]
		const files = await Promise.all(paths.map(path => fs.readFile(path)))
		await Promise.all(paths.map(path => fs.unlink(path)))
		expect(files.map(sha256)).toEqual([result.fileEncSha256, ...(saveOriginal ? [hash] : [])])
	})
	expect(sha256(Buffer.concat(chunks))).toEqual(hash)
	// all encrypted parts and all copies but the one of the last chunk
	expectReleased(beforeLast, 9.9 * MB, 10.1 * MB)
})

it('keeps the start of a sticker until it knows whether it is animated', async () => {
	const chunk = (type: string, payload: Buffer) => {
		const size = Buffer.alloc(4)
		size.writeUInt32LE(payload.length)
		return Buffer.concat([Buffer.from(type), size, payload])
	}

	const sticker = chunk(
		'RIFF',
		Buffer.concat([
			Buffer.from('WEBP'),
			chunk('VP8X', Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
			chunk('ANIM', Buffer.alloc(6)),
			chunk('ANMF', Buffer.alloc(100, 1))
		])
	)
	const mediaKey = randomBytes(32)
	const encrypt = async (parts: Buffer[]) => {
		const result = await encryptedStream({ stream: Readable.from(parts) }, 'sticker', { mediaKey })
		await fs.unlink(result.encFilePath)
		return result.firstFrameSidecar
	}

	const expected = await encrypt([sticker])
	expect(expected).toHaveLength(10)
	const size = getDefaultHighWaterMark(false)
	// each block is in the file, and freed, before the next one comes
	setDefaultHighWaterMark(false, 16)
	try {
		expect(await encrypt([sticker.subarray(0, 17), sticker.subarray(17)])).toEqual(expected)
	} finally {
		setDefaultHighWaterMark(false, size)
	}
})
