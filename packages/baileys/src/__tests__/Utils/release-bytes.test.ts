import { jest } from '@jest/globals'
import { createHash, randomBytes } from 'crypto'
import nodeFs, { promises as fs } from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { join } from 'path'
import { getDefaultHighWaterMark, Readable, setDefaultHighWaterMark } from 'stream'
import * as tls from 'tls'
import type { SocketConfig } from '../../Types'
import { canFreeBytes, canReleaseBytes, releaseBytes } from '../../Utils/media-stream'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { encryptedStream, getWAUploadToServer } from '../../Utils/messages-media'
import { MAX_FILE_IN_MEMORY, MAX_FILES_IN_MEMORY, takeUploadMemory } from '../../Utils/upload-memory'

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

	const makeUpload = (hosts = 1) => {
		const { port } = server.address() as net.AddressInfo
		return getWAUploadToServer(
			{ customUploadHosts: [], fetchAgent: agent, logger, options: {} } as unknown as SocketConfig,
			async () => ({
				auth: 'auth',
				ttl: 60,
				fetchDate: new Date(),
				hosts: Array.from({ length: hosts }, () => ({ hostname: `127.0.0.1:${port}`, maxContentLengthBytes: 1e9 }))
			})
		)
	}

	const send = async (document: Buffer, upload = makeUpload()) => {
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
						record(socket, seen)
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

	const listenWithoutTls = async (handler = answer) => {
		await listen(http.createServer(handler))
		agent = new https.Agent()
		const { port } = server.address() as net.AddressInfo
		Object.assign(agent, { createConnection: () => net.connect(port, '127.0.0.1') })
	}

	/** Whether the upload that `work` starts goes through a temporary file. Checks that none is left. */
	const usesDisk = async (work: () => Promise<unknown>) => {
		const paths: string[] = []
		const { open } = nodeFs
		const spy = jest.spyOn(nodeFs, 'open').mockImplementation((...args: Parameters<typeof open>) => {
			if ((args[1] as unknown) === 'w') paths.push(String(args[0]))
			return open(...args)
		})
		try {
			await work()
		} finally {
			spy.mockRestore()
		}

		expect(paths.filter(path => nodeFs.existsSync(path))).toEqual([])
		return paths.length > 0
	}

	itOnNode('sends a small Buffer from memory and frees it after the answer', async () => {
		await listenWithTls()
		const document = randomBytes(300_000)
		const hash = sha256(document)
		const released = await countReleased(async () => {
			expect(await usesDisk(() => send(document))).toBe(!canFreeBytes)
		})
		expect(sha256(document)).toEqual(hash)
		// the encrypted part and the file made of it
		expectReleased(released, 600_000, 601_000)
	})

	it('sends a file from memory again when the first server fails, and only then frees it', async () => {
		let requests = 0
		await listenWithoutTls((req, res) => {
			if (++requests === 1) {
				// answers before it has read the file
				res.statusCode = 500
				res.end('{}')
				req.resume()
			} else {
				answer(req, res)
			}
		})
		await send(randomBytes(MAX_FILE_IN_MEMORY), makeUpload(2))
		expect(requests).toBe(2)
	})

	it('sends a file from memory to where a redirect points', async () => {
		await listenWithoutTls((req, res) => {
			if (req.url!.startsWith('/moved')) {
				answer(req, res)
			} else {
				req.resume()
				req.on('end', () => res.writeHead(307, { location: '/moved' }).end())
			}
		})
		await send(randomBytes(200_000))
	})

	it('gives the memory back when all servers fail', async () => {
		await listenWithoutTls((req, res) => {
			req.resume()
			req.on('end', () => res.end('{}'))
		})
		for (let sent = 0; sent <= MAX_FILES_IN_MEMORY; sent += MAX_FILE_IN_MEMORY) {
			await expect(send(randomBytes(MAX_FILE_IN_MEMORY))).rejects.toThrow('Media upload failed on all hosts')
		}

		if (canFreeBytes) {
			takeUploadMemory(MAX_FILE_IN_MEMORY)!()
		}
	})

	it('uses the disk for a large file, and for a small one while too much is in memory', async () => {
		await listenWithoutTls()
		expect(await usesDisk(() => send(randomBytes(MAX_FILE_IN_MEMORY + 1)))).toBe(true)

		const taken = Array.from({ length: MAX_FILES_IN_MEMORY / MAX_FILE_IN_MEMORY }, () =>
			takeUploadMemory(MAX_FILE_IN_MEMORY)
		)
		received = []
		expect(await usesDisk(() => send(randomBytes(1000)))).toBe(true)
		taken.forEach(giveBack => giveBack?.())
		received = []
		expect(await usesDisk(() => send(randomBytes(1000)))).toBe(!canFreeBytes)
	})

	it("gives an app's own upload function the path of a file", async () => {
		await listenWithoutTls()
		const upload = makeUpload()
		let size: number | undefined
		await send(randomBytes(1000), async (path, options) => {
			size = (await fs.stat(path)).size
			return upload(path, options)
		})
		expect(size).toBe(1018)
	})

	it('leaves them alone when the agent opens connections of its own', async () => {
		await listenWithoutTls()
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
	const spy = jest.spyOn(nodeFs, 'write').mockImplementation((...args: Parameters<typeof write>) => {
		slowWrites++
		setTimeout(() => write(...args), 5)
	})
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

describe('a file that is encrypted in memory', () => {
	const mediaKey = randomBytes(32)
	const segment = (marker: number, payload: number[]) => Buffer.from([0xff, marker, 0, payload.length + 2, ...payload])
	const progressiveJpeg = Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		segment(0xc2, [8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]),
		segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 0, 0]),
		Buffer.alloc(40, 0x11),
		segment(0xda, [1, 1, 0x11, 1, 5, 0]),
		Buffer.alloc(40, 0x22),
		segment(0xda, [1, 1, 0x11, 6, 63, 0]),
		Buffer.alloc(40, 0x33),
		Buffer.from([0xff, 0xd9])
	])

	it.each([
		['document', async () => Buffer.alloc(0)],
		['document', async () => randomBytes(15)],
		['document', async () => randomBytes(16)],
		['video', async () => randomBytes(200_000)],
		['audio', async () => randomBytes(65_536)],
		['image', async () => progressiveJpeg],
		['sticker', () => fs.readFile(join(process.cwd(), 'Media/octopus.webp'))]
	] as const)('is the same as one on disk: %s', async (type, read) => {
		const file = await read()
		const { encFilePath, encrypted: none, ...onDisk } = await encryptedStream(file, type, { mediaKey })
		const {
			encFilePath: path,
			encrypted,
			...inMemory
		} = await encryptedStream(file, type, { mediaKey, inMemory: true })
		try {
			expect(none).toBeUndefined()
			expect(path).toBe('')
			expect(sha256(encrypted!)).toEqual(onDisk.fileEncSha256)
			expect(encrypted!.equals(await fs.readFile(encFilePath))).toBe(true)
			expect(inMemory).toEqual(onDisk)
			expect(!!inMemory.scansSidecar).toBe(type === 'image')
		} finally {
			await fs.unlink(encFilePath)
		}
	})
})
