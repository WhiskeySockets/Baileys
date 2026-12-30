import { beforeAll, jest } from '@jest/globals'
import { createHash, randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import P from 'pino'
import type { WAMessage } from '../../Types'
import { downloadMediaMessage } from '../../Utils/messages'
import { downloadContentFromMessage, encryptedStream, type MediaDownloadOptions } from '../../Utils/messages-media'

const DIRECT_PATH = '/v/t62.15575-24/123_456_n.enc?ccb=11-4&oh=abc&oe=def&_nc_sid=5e03e0'

// stop at the request: we only care about which URL is fetched
const captureDownloadUrl = async (message: { url?: string; directPath?: string }) => {
	const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop'))
	try {
		await expect(downloadContentFromMessage({ mediaKey: randomBytes(32), ...message }, 'sticker')).rejects.toThrow(
			'stop'
		)
		return String(fetchSpy.mock.calls[0]?.[0])
	} finally {
		fetchSpy.mockRestore()
	}
}

describe('downloadContentFromMessage host', () => {
	it('uses the default media host when the url points to a.whatsapp.net', async () => {
		const url = await captureDownloadUrl({
			url: `https://a.whatsapp.net${DIRECT_PATH}&mms3=true`,
			directPath: DIRECT_PATH
		})

		expect(url).toBe(`https://mmg.whatsapp.net${DIRECT_PATH}`)
	})

	it('keeps a real media host carried by the url', async () => {
		const url = await captureDownloadUrl({
			url: `https://media-cdn-1.cdn.whatsapp.net${DIRECT_PATH}&mms3=true`,
			directPath: DIRECT_PATH
		})

		expect(url).toBe(`https://media-cdn-1.cdn.whatsapp.net${DIRECT_PATH}`)
	})

	it('uses the default media host when there is no url', async () => {
		const url = await captureDownloadUrl({ directPath: DIRECT_PATH })

		expect(url).toBe(`https://mmg.whatsapp.net${DIRECT_PATH}`)
	})
})

describe('downloadContentFromMessage host validation', () => {
	it.each([
		['a userinfo prefix', '@attacker.example/x.enc'],
		['a host suffix', '.attacker.example/x.enc'],
		['a port', ':8080/x.enc'],
		['a protocol-relative path', '//attacker.example/x.enc'],
		['no leading slash', 'x.enc']
	])('rejects a directPath with %s', async (_, directPath) => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not fetch'))
		try {
			await expect(downloadContentFromMessage({ mediaKey: randomBytes(32), directPath }, 'image')).rejects.toThrow(
				'Invalid media directPath'
			)
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it.each([
		['a host outside whatsapp.net', 'https://attacker.example/x.enc'],
		['a look-alike suffix', 'https://mmg.whatsapp.net.attacker.example/x.enc'],
		['a look-alike domain', 'https://evilwhatsapp.net/x.enc'],
		['plain http', 'http://mmg.whatsapp.net/x.enc'],
		['a port', 'https://mmg.whatsapp.net:8443/x.enc'],
		['credentials', 'https://user:pass@mmg.whatsapp.net/x.enc'],
		['a private address', 'https://169.254.169.254/latest/meta-data']
	])('ignores a url with %s and uses the default host', async (_, url) => {
		await expect(captureDownloadUrl({ url, directPath: DIRECT_PATH })).resolves.toBe(
			`https://mmg.whatsapp.net${DIRECT_PATH}`
		)
	})

	it('refuses a message with only a url outside WhatsApp media hosts', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not fetch'))
		try {
			await expect(
				downloadContentFromMessage({ mediaKey: randomBytes(32), url: 'http://127.0.0.1:6379/' }, 'image')
			).rejects.toThrow('not on a WhatsApp media host')
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('still downloads a message with only a WhatsApp media url', async () => {
		const url = `https://mmg.whatsapp.net${DIRECT_PATH}`
		await expect(captureDownloadUrl({ url })).resolves.toBe(url)
	})

	it('downloads a url on the host the caller passed explicitly', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop'))
		try {
			await expect(
				downloadContentFromMessage(
					{ mediaKey: randomBytes(32), url: 'https://media.example.test/upload/abc.enc' },
					'image',
					{ host: 'media.example.test' }
				)
			).rejects.toThrow('stop')
			expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://media.example.test/upload/abc.enc')
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('lets the caller pick the host explicitly', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop'))
		try {
			await expect(
				downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image', {
					host: 'media.example.test'
				})
			).rejects.toThrow('stop')
			expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`https://media.example.test${DIRECT_PATH}`)
		} finally {
			fetchSpy.mockRestore()
		}
	})
})

describe('downloadContentFromMessage media MAC', () => {
	const plaintext = randomBytes(1000)
	let mediaKey: Uint8Array
	let encrypted: Buffer

	beforeAll(async () => {
		const result = await encryptedStream(plaintext, 'image')
		mediaKey = result.mediaKey
		encrypted = await fs.readFile(result.encFilePath)
		await fs.unlink(result.encFilePath)
	})

	const download = async (body: Buffer, opts: MediaDownloadOptions = {}) => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)))
		try {
			const stream = await downloadContentFromMessage({ mediaKey, directPath: DIRECT_PATH }, 'image', opts)
			const chunks: Buffer[] = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			return Buffer.concat(chunks)
		} finally {
			fetchSpy.mockRestore()
		}
	}

	it('decrypts media whose MAC matches', async () => {
		await expect(download(encrypted)).resolves.toEqual(plaintext)
	})

	it('rejects media whose ciphertext was changed', async () => {
		const tampered = Buffer.from(encrypted)
		tampered[20]! ^= 0x01
		await expect(download(tampered)).rejects.toThrow('Media MAC mismatch')
	})

	it('rejects media whose MAC was changed', async () => {
		const tampered = Buffer.from(encrypted)
		tampered[tampered.length - 1]! ^= 0x01
		await expect(download(tampered)).rejects.toThrow('Media MAC mismatch')
	})

	it('rejects truncated media', async () => {
		await expect(download(encrypted.subarray(0, encrypted.length - 4))).rejects.toThrow(
			'Media file is truncated or malformed'
		)
		await expect(download(encrypted.subarray(0, 5))).rejects.toThrow('Media file is truncated or malformed')
	})

	it('does not check the MAC when the caller sets its own Range header', async () => {
		const ciphertextOnly = encrypted.subarray(0, encrypted.length - 10)
		const decrypted = await download(ciphertextOnly, {
			options: { headers: { Range: `bytes=0-${ciphertextOnly.length - 1}` } }
		})
		expect(decrypted).toEqual(plaintext)
	})

	it('preserves Headers instances including Range and custom headers', async () => {
		const ciphertextOnly = encrypted.subarray(0, encrypted.length - 10)
		let capturedHeaders: Headers | undefined
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			capturedHeaders = new Headers(init?.headers)
			return new Response(new Uint8Array(ciphertextOnly))
		})
		try {
			const chunks: Buffer[] = []
			for await (const chunk of await downloadContentFromMessage({ mediaKey, directPath: DIRECT_PATH }, 'image', {
				options: {
					headers: new Headers({
						Range: `bytes=0-${ciphertextOnly.length - 1}`,
						'X-Custom-Header': 'custom-value'
					})
				}
			})) {
				chunks.push(chunk)
			}

			expect(Buffer.concat(chunks)).toEqual(plaintext)
			expect(capturedHeaders?.get('range')).toBe(`bytes=0-${ciphertextOnly.length - 1}`)
			expect(capturedHeaders?.get('x-custom-header')).toBe('custom-value')
			expect(capturedHeaders?.get('origin')).toBe('https://web.whatsapp.com')
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('replaces lowercase origin and range headers without duplicating them', async () => {
		let capturedHeaders: Headers | undefined
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			capturedHeaders = new Headers(init?.headers)
			return new Response(new Uint8Array(encrypted.subarray(0, 64)))
		})
		try {
			const chunks: Buffer[] = []
			for await (const chunk of await downloadContentFromMessage({ mediaKey, directPath: DIRECT_PATH }, 'image', {
				endByte: 40,
				options: {
					headers: {
						origin: 'https://other.example',
						range: 'bytes=0-10'
					}
				}
			})) {
				chunks.push(chunk)
			}

			expect(Buffer.concat(chunks)).toEqual(plaintext.subarray(0, 40))
			expect(capturedHeaders?.get('origin')).toBe('https://web.whatsapp.com')
			expect(capturedHeaders?.get('range')).toBe('bytes=0-58')
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('does not check the MAC on range downloads', async () => {
		const decrypted = await download(encrypted.subarray(0, 64), { endByte: 40 })
		expect(decrypted).toEqual(plaintext.subarray(0, 40))
	})
})

describe('downloadContentFromMessage connection errors', () => {
	it('reports a connection that drops mid-download on the returned stream', async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(64))
				controller.error(new Error('socket hang up'))
			}
		})
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
		const uncaught = jest.fn()
		process.on('uncaughtException', uncaught)
		try {
			const stream = await downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image')
			await expect(
				(async () => {
					const chunks: Buffer[] = []
					for await (const chunk of stream) {
						chunks.push(chunk)
					}
				})()
			).rejects.toThrow('socket hang up')
			expect(uncaught).not.toHaveBeenCalled()
		} finally {
			process.off('uncaughtException', uncaught)
			fetchSpy.mockRestore()
		}
	})
})

describe('downloadContentFromMessage redirects', () => {
	const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } })

	const downloadWith = async (...responses: Response[]) => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch')
		for (const response of responses) {
			fetchSpy.mockResolvedValueOnce(response)
		}

		try {
			const stream = await downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image', {
				startByte: 0,
				endByte: 16
			})
			stream.destroy()
			return fetchSpy.mock.calls.map(([url, init]) => ({ url: String(url), redirect: init?.redirect }))
		} finally {
			fetchSpy.mockRestore()
		}
	}

	it('refuses a redirect off WhatsApp media hosts', async () => {
		await expect(downloadWith(redirectTo('https://attacker.example/x'))).rejects.toThrow(
			'Media redirect is not allowed'
		)
		await expect(downloadWith(redirectTo('http://mmg.whatsapp.net/x'))).rejects.toThrow('Media redirect is not allowed')
		await expect(downloadWith(redirectTo('https://a.whatsapp.net/x'))).rejects.toThrow('Media redirect is not allowed')
	})

	it('follows a redirect to another WhatsApp media host', async () => {
		const calls = await downloadWith(
			redirectTo('https://media-fra3-1.cdn.whatsapp.net/v/x.enc'),
			new Response(new Uint8Array(32))
		)
		expect(calls).toEqual([
			{ url: `https://mmg.whatsapp.net${DIRECT_PATH}`, redirect: 'manual' },
			{ url: 'https://media-fra3-1.cdn.whatsapp.net/v/x.enc', redirect: 'manual' }
		])
	})

	it('does not send credentials to a redirect on another host', async () => {
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(redirectTo('/again'))
			.mockResolvedValueOnce(redirectTo('https://media-fra3-1.cdn.whatsapp.net/v/x.enc'))
			.mockResolvedValueOnce(new Response(new Uint8Array(32)))
		try {
			const stream = await downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image', {
				startByte: 0,
				endByte: 16,
				options: { headers: { authorization: 'Bearer secret', 'x-other': 'kept' } }
			})
			stream.destroy()
			const sent = fetchSpy.mock.calls.map(([, init]) => new Headers(init?.headers))
			expect(sent.map(h => h.get('authorization'))).toEqual(['Bearer secret', 'Bearer secret', null])
			expect(sent.map(h => h.get('x-other'))).toEqual(['kept', 'kept', 'kept'])
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('stops after too many redirects', async () => {
		const hops = Array.from({ length: 7 }, () => redirectTo('https://mmg.whatsapp.net/again'))
		await expect(downloadWith(...hops)).rejects.toThrow('Media redirect is not allowed')
	})
})

describe('downloadContentFromMessage ranges', () => {
	const plain = randomBytes(100)

	/** serves the requested range in pieces of `pieceSize` bytes */
	const downloadRange = async (
		range: MediaDownloadOptions,
		pieceSize: number,
		plain: Buffer,
		damage?: (file: Buffer) => void
	) => {
		const { mediaKey, encFilePath } = await encryptedStream(plain, 'image')
		const file = await fs.readFile(encFilePath)
		await fs.unlink(encFilePath)
		damage?.(file)
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
			const [, from, to] = new Headers(init?.headers).get('range')?.match(/bytes=(\d+)-(\d*)/) ?? []
			const body = file.subarray(Number(from ?? 0), to ? Number(to) + 1 : undefined)
			return new Response(
				new ReadableStream({
					start(controller) {
						for (let i = 0; i < body.length; i += pieceSize) {
							controller.enqueue(new Uint8Array(body.subarray(i, i + pieceSize)))
						}

						controller.close()
					}
				})
			)
		})
		try {
			const chunks: Buffer[] = []
			for await (const chunk of await downloadContentFromMessage(
				{ mediaKey, directPath: DIRECT_PATH },
				'image',
				range
			)) {
				chunks.push(chunk)
			}

			return Buffer.concat(chunks)
		} finally {
			fetchSpy.mockRestore()
		}
	}

	it.each([
		[{ startByte: 5 }, 1000],
		[{ startByte: 40 }, 1000],
		[{ startByte: 40 }, 7],
		[{ startByte: 40, endByte: 70 }, 1000],
		[{ startByte: 40, endByte: 70 }, 7],
		[{ endByte: 30 }, 7]
	])('returns exactly the bytes of %j in pieces of %i', async (range, pieceSize) => {
		const { startByte, endByte } = range as MediaDownloadOptions
		await expect(downloadRange(range, pieceSize, plain)).resolves.toEqual(plain.subarray(startByte, endByte))
	})

	// the padding is 1 to 16 bytes long, and a whole block when the size is a multiple of 16
	it.each([0, 1, 15, 16, 17, 79, 80, 81])('returns no padding at the end of a file of %i bytes', async size => {
		const file = randomBytes(size)
		for (const startByte of new Set([0, 1, 16, 40, size - 1, size].filter(start => start >= 0 && start <= size))) {
			for (const endByte of [size - 1, size, size + 1, size + 15, size + 16, size + 17, size + 1000]) {
				if (endByte <= startByte) continue
				for (const pieceSize of [7, 1000]) {
					const bytes = await downloadRange({ startByte, endByte }, pieceSize, file)
					expect({ startByte, endByte, bytes }).toEqual({
						startByte,
						endByte,
						bytes: file.subarray(startByte, endByte)
					})
				}
			}
		}
	})

	// 100 bytes have 12 bytes of padding. A changed byte changes the same byte of the next block, here one of them.
	it.each(Array.from({ length: 12 }, (_, i) => i))('rejects a file with byte %i of its padding damaged', async i => {
		const damage = (file: Buffer) => void (file[84 + i]! ^= 1)
		for (const range of [{ endByte: 1000 }, { endByte: 100 }, { startByte: 90, endByte: 1000 }]) {
			await expect(downloadRange(range, 1000, plain, damage)).rejects.toThrow('Media file is truncated or malformed')
		}
	})

	it.each([0, 17, 255])('rejects a file with a padding length of %i', async length => {
		const damage = (file: Buffer) => void (file[95]! ^= 12 ^ length)
		await expect(downloadRange({ endByte: 1000 }, 1000, plain, damage)).rejects.toThrow(
			'Media file is truncated or malformed'
		)
	})

	it('keeps bytes that look like padding in the middle of a file', async () => {
		const file = Buffer.alloc(100, 1)
		for (let endByte = 1; endByte <= 100; endByte++) {
			await expect(downloadRange({ endByte }, 1000, file)).resolves.toEqual(file.subarray(0, endByte))
		}
	})
})

describe('unencrypted channel media', () => {
	const directPath = '/o1/v/t24/f2/m231/image.jpg?ccb=9-4&oh=abc&oe=def'
	const file = Buffer.from('raw channel image bytes')
	const fileSha256 = createHash('sha256').update(file).digest()
	let fetchSpy: ReturnType<typeof mockFetch>
	const mockFetch = (body: Buffer, status = 200) =>
		jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array(body), { status }))

	const download = (
		imageMessage: object,
		{ jid = '120363000000000000@newsletter', ...options }: MediaDownloadOptions & { jid?: string } = {}
	) => downloadMediaMessage({ key: { remoteJid: jid, id: 'A' }, message: { imageMessage } }, 'buffer', options)

	afterEach(() => fetchSpy.mockRestore())

	it('downloads a channel post by its directPath and checks the hash', async () => {
		fetchSpy = mockFetch(file)

		await expect(download({ directPath, fileSha256, thumbnailDirectPath: '/thumb.jpg' })).resolves.toEqual(file)
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`https://mmg.whatsapp.net${directPath}`)
	})

	it('rejects a file that does not match its hash', async () => {
		fetchSpy = mockFetch(Buffer.from('something else'))

		await expect(download({ directPath, fileSha256 })).rejects.toThrow('Media SHA-256 mismatch')
	})

	it('asks for the requested bytes only', async () => {
		fetchSpy = mockFetch(file.subarray(4, 11), 206)

		await expect(download({ directPath, fileSha256 }, { startByte: 4, endByte: 11 })).resolves.toEqual(
			file.subarray(4, 11)
		)
		expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('range')).toBe('bytes=4-10')
	})

	it('rejects a whole file when a range was asked for', async () => {
		fetchSpy = mockFetch(file)

		await expect(download({ directPath }, { startByte: 4, endByte: 11 })).rejects.toThrow('ignored the requested byte')
		await expect(download({ directPath }, { options: { headers: { Range: 'bytes=4-10' } } })).rejects.toThrow(
			'ignored the requested byte'
		)
	})

	it('reports an expired file without asking for a re-upload', async () => {
		fetchSpy = mockFetch(Buffer.alloc(0), 404)
		const reuploadRequest = jest.fn<(msg: WAMessage) => Promise<WAMessage>>()

		await expect(
			downloadMediaMessage(
				{ key: { remoteJid: '1@newsletter', id: 'A' }, message: { imageMessage: { directPath } } },
				'buffer',
				{},
				{ reuploadRequest, logger: P({ level: 'silent' }) }
			)
		).rejects.toMatchObject({ output: { statusCode: 404 } })
		expect(reuploadRequest).not.toHaveBeenCalled()
	})

	it.each(['15550000001@s.whatsapp.net', '120363000000000000@g.us'])('still needs a media key in %s', async jid => {
		fetchSpy = mockFetch(file)

		await expect(download({ directPath, fileSha256 }, { jid, allowUnencrypted: true })).rejects.toThrow('media key')
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('only accepts media from WhatsApp hosts', async () => {
		fetchSpy = mockFetch(file)

		await expect(download({ url: 'https://attacker.example/image.jpg', fileSha256 })).rejects.toThrow('media host')
		expect(fetchSpy).not.toHaveBeenCalled()
	})
})
