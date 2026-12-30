import { jest } from '@jest/globals'
import { createHash, randomBytes } from 'crypto'
import nodeFs, { promises as fs } from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { join } from 'path'
import type { SocketConfig } from '../../Types'
import { canFreeBytes, freeBytes } from '../../Utils/media-stream'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { encryptedStream, getWAUploadToServer } from '../../Utils/messages-media'
import {
	getEncryptedLength,
	MAX_FILE_IN_MEMORY,
	MAX_FILES_IN_MEMORY,
	takeUploadMemory
} from '../../Utils/upload-memory'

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

/** How many bytes were freed while `work` ran. Older versions of Node can't. */
const countReleased = async (work: () => Promise<unknown>) => {
	if (!canFreeBytes) {
		await work()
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
		await work()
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
	const pool = Buffer.from(new Uint8Array(Buffer.from('firstsecond')).buffer)
	const pooled = [pool.subarray(0, 5), pool.subarray(5)]
	pooled.forEach(freeBytes)
	expect(pooled.map(String)).toEqual(['first', 'second'])

	const whole = Buffer.allocUnsafeSlow(MB)
	freeBytes(whole.subarray(1))
	expect(whole).toHaveLength(MB)
	freeBytes(whole)
	expect(whole).toHaveLength(canFreeBytes ? 0 : MB)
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

	const listenWithTls = async (handler = answer) => {
		await listen(https.createServer({ ...PSK, pskCallback: () => key }, handler))
		agent = new https.Agent({
			...PSK,
			keepAlive: true,
			pskCallback: () => ({ psk: key, identity: 'test' }),
			checkServerIdentity: () => undefined
		})
	}

	const listenWithoutTls = async (handler = answer) => {
		await listen(http.createServer(handler))
		agent = new https.Agent()
		const { port } = server.address() as net.AddressInfo
		Object.assign(agent, { createConnection: () => net.connect(port, '127.0.0.1') })
	}

	type Write = (data: Uint8Array | string, ...rest: never[]) => boolean

	/** Wraps `write` of a request or socket as tools that record requests do. Gives a function that undoes it. */
	const record = (target: object, seen: Uint8Array[]) => {
		const own = Object.getOwnPropertyDescriptor(target, 'write')
		const { write } = target as { write: Write }
		;(target as { write: Write }).write = function (this: unknown, data, ...rest) {
			if (typeof data !== 'string') seen.push(data)
			return write.call(this, data, ...rest)
		}

		return () => {
			delete (target as { write?: Write }).write
			if (own) Object.defineProperty(target, 'write', own)
		}
	}

	it.each([
		[
			"the agent's socket",
			(seen: Uint8Array[]) => {
				const { createConnection } = agent as unknown as { createConnection: (...args: unknown[]) => net.Socket }
				Object.assign(agent, {
					createConnection: (...args: unknown[]) => {
						const socket = createConnection.apply(agent, args)
						record(socket, seen)
						return socket
					}
				})
				return () => {}
			}
		],
		['every socket', (seen: Uint8Array[]) => record(net.Socket.prototype, seen)],
		['every request', (seen: Uint8Array[]) => record(http.OutgoingMessage.prototype, seen)]
	])('keeps the bytes that a wrapper of %s saw', async (_, wrap) => {
		await (process.versions.bun ? listenWithoutTls() : listenWithTls())
		const seen: Uint8Array[] = []
		const undo = wrap(seen)
		try {
			await send(randomBytes(300_000))
		} finally {
			undo()
		}

		expect(sha256(Buffer.concat(seen))).toEqual(sha256(received[0]!))
	})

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

	itOnNode('sends a small Buffer from memory and frees the parts it is encrypted in', async () => {
		await listenWithTls()
		const document = randomBytes(300_000)
		const hash = sha256(document)
		const released = await countReleased(async () => {
			expect(await usesDisk(() => send(document))).toBe(!canFreeBytes)
		})
		expect(sha256(document)).toEqual(hash)
		expectReleased(released, 300_000, 301_000)
	})

	it('sends a file from memory again when the first server fails', async () => {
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

	it('spills a stalled in-memory upload to disk, retries on the next host, and cleans up the spill file', async () => {
		let requests = 0
		await listenWithoutTls((req, res) => {
			if (++requests === 1) {
				// hold the first attempt past MEMORY_UPLOAD_SPILL_MS so it spills and frees memory, then fail it
				setTimeout(() => {
					res.statusCode = 500
					res.end('{}')
					req.resume()
				}, 700)
			} else {
				answer(req, res)
			}
		})
		const bytes = randomBytes(200_000)
		await send(bytes, makeUpload(2))
		expect(requests).toBe(2)
		expect(received).toHaveLength(1)
		expect(received[0]!.length).toBeGreaterThanOrEqual(bytes.length)
		expect(countFreePlaces()).toBe(allPlaces)
	})

	it('completes a slow upload that spills mid-transfer without corrupting in-flight chunks', async () => {
		const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
			const chunks: Buffer[] = []
			req.pause()
			const timer = setInterval(() => {
				const chunk = req.read(16 * 1024) as Buffer | null
				if (chunk) {
					chunks.push(chunk)
				}
			}, 40)
			req.on('end', () => {
				clearInterval(timer)
				received.push(Buffer.concat(chunks))
				res.end(JSON.stringify({ url: 'https://mmg.whatsapp.net/a', direct_path: '/a' }))
			})
			req.on('close', () => clearInterval(timer))
		}

		await (process.versions.bun ? listenWithoutTls(handler) : listenWithTls(handler))
		const bytes = randomBytes(300_000)
		await send(bytes)
		expect(received).toHaveLength(1)
		expect(countFreePlaces()).toBe(allPlaces)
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

	/** How many more files of the largest size may be sent from memory now. */
	const countFreePlaces = () => {
		const taken: (() => void)[] = []
		for (let giveBack; (giveBack = takeUploadMemory(MAX_FILE_IN_MEMORY)); ) taken.push(giveBack)
		taken.forEach(giveBack => giveBack())
		return taken.length
	}

	const allPlaces = canFreeBytes ? Math.floor(MAX_FILES_IN_MEMORY / getEncryptedLength(MAX_FILE_IN_MEMORY)) : 0

	it('gives the memory back each time a server breaks off in the middle of its answer', async () => {
		await listenWithoutTls((req, res) => {
			req.resume()
			req.on('end', () => res.writeHead(200, { 'content-length': 100 }).write('{', () => res.destroy()))
		})
		// more often than there are places
		for (let sent = 0; sent < 30; sent++) {
			await expect(send(randomBytes(MAX_FILE_IN_MEMORY))).rejects.toThrow('Media upload failed on all hosts')
			expect(countFreePlaces()).toBe(allPlaces)
		}
	})

	it('goes to the next server when one breaks off its answer, or answers before it has the file', async () => {
		let requests = 0
		await listenWithoutTls((req, res) => {
			requests++
			if (requests === 1) {
				req.resume()
				req.on('end', () => res.writeHead(200, { 'content-length': 100 }).write('{', () => res.destroy()))
			} else if (requests === 2) {
				// never reads the file
				req.socket.write('HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n')
			} else {
				answer(req, res)
			}
		})
		await send(randomBytes(MAX_FILE_IN_MEMORY), makeUpload(3))
		expect(requests).toBe(3)
		expect(countFreePlaces()).toBe(allPlaces)
	})

	it('uses the connection again after a file from memory', async () => {
		await listenWithoutTls()
		agent.destroy()
		agent = new https.Agent({ keepAlive: true })
		const { port } = server.address() as net.AddressInfo
		let connections = 0
		const createConnection = () => {
			connections++
			return net.connect(port, '127.0.0.1')
		}

		Object.assign(agent, { createConnection })
		for (let sent = 0; sent < 5; sent++) {
			received = []
			await send(randomBytes(MAX_FILE_IN_MEMORY))
		}

		expect(connections).toBe(1)
	})

	it('uses the disk for a large file, and for a small one while too much is in memory', async () => {
		await listenWithoutTls()
		expect(await usesDisk(() => send(randomBytes(MAX_FILE_IN_MEMORY + 1)))).toBe(true)

		const taken: (() => void)[] = []
		for (const length of [MAX_FILE_IN_MEMORY, 1000]) {
			for (let giveBack; (giveBack = takeUploadMemory(length)); ) taken.push(giveBack)
		}

		received = []
		expect(await usesDisk(() => send(randomBytes(1000)))).toBe(true)
		taken.forEach(giveBack => giveBack())
		received = []
		expect(await usesDisk(() => send(randomBytes(1000)))).toBe(!canFreeBytes)
	})

	it('counts what a file takes once it is encrypted', () => {
		if (!canFreeBytes) return
		const taken: (() => void)[] = []
		for (let giveBack; (giveBack = takeUploadMemory(16)); ) taken.push(giveBack)
		taken.forEach(giveBack => giveBack())
		// 16 bytes, a block of padding and 10 bytes of the MAC
		expect(taken).toHaveLength(Math.floor(MAX_FILES_IN_MEMORY / 42))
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
