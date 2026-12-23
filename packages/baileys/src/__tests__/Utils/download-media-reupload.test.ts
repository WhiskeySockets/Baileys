import { beforeAll, jest } from '@jest/globals'
import { hkdfSync, randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from '../../../WAProto/index.js'
import type { WAMessage } from '../../Types'
import { aesDecryptGCM, aesEncryptGCM } from '../../Utils/crypto'
import type { ILogger } from '../../Utils/logger'
import { downloadMediaMessage } from '../../Utils/messages'
import { decryptMediaRetryData, encryptedStream, encryptMediaRetryRequest } from '../../Utils/messages-media'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as unknown as ILogger

const EXPIRED_PATH = '/v/t62.7118-24/expired.enc?ccb=11-4&oh=abc&oe=def'
const FRESH_PATH = '/v/t62.7118-24/fresh.enc?ccb=11-4&oh=abc&oe=def'

describe('downloadMediaMessage reupload', () => {
	const plaintext = randomBytes(1000)
	let mediaKey: Uint8Array
	let encrypted: Buffer

	beforeAll(async () => {
		const result = await encryptedStream(plaintext, 'image')
		mediaKey = result.mediaKey
		encrypted = await fs.readFile(result.encFilePath)
		await fs.unlink(result.encFilePath)
	})

	const makeMessage = (): WAMessage => ({
		key: { remoteJid: '1234567890@s.whatsapp.net', fromMe: false, id: 'ABCDEF0123' },
		message: {
			imageMessage: {
				url: `https://mmg.whatsapp.net${EXPIRED_PATH}`,
				directPath: EXPIRED_PATH,
				mediaKey,
				mimetype: 'image/jpeg'
			}
		}
	})

	/** The CDN answers `expiredStatus` for the old path and serves the file on the fresh one */
	const mockCdn = (expiredStatus: number) =>
		jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
			if (String(input).includes('fresh.enc')) {
				return new Response(new Uint8Array(encrypted))
			}

			return new Response(null, { status: expiredStatus })
		})

	const reuploadToFreshPath = async (msg: WAMessage) => {
		msg.message!.imageMessage!.directPath = FRESH_PATH
		msg.message!.imageMessage!.url = `https://mmg.whatsapp.net${FRESH_PATH}`
		return msg
	}

	it.each([410, 404])('asks for a reupload when the CDN answers %d', async status => {
		const fetchSpy = mockCdn(status)
		const reuploadRequest = jest.fn(reuploadToFreshPath)
		try {
			const buffer = await downloadMediaMessage(makeMessage(), 'buffer', {}, { logger, reuploadRequest })

			expect(reuploadRequest).toHaveBeenCalledTimes(1)
			expect(buffer).toEqual(plaintext)
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('maps a throwing message content getter to a Boom, not raw', async () => {
		const message = makeMessage()
		Object.defineProperty(message, 'message', {
			get: () => {
				throw new Error('content boom secret-token')
			}
		})
		const error = await downloadMediaMessage(message, 'buffer', {}).catch(e => e)

		expect(error.output?.statusCode).toBe(400)
		expect(error.message).toBe('Invalid message content')
		expect(error.message).not.toContain('secret-token')
	})

	it('keeps the first download options for the reupload retry', async () => {
		const ranges: (string | null)[] = []
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const range = new Headers(init?.headers).get('range')
			ranges.push(range)
			if (String(input).includes('fresh.enc')) {
				// the CDN serves from the range start, as a real one does
				const start = Number(/bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0)
				return new Response(new Uint8Array(encrypted.subarray(start)))
			}

			return new Response(null, { status: 410 })
		})
		let startByteReads = 0
		const options = {}
		Object.defineProperty(options, 'startByte', {
			enumerable: true,
			get: () => {
				startByteReads++
				return startByteReads === 1 ? 32 : 48
			}
		})
		try {
			const buffer = await downloadMediaMessage(makeMessage(), 'buffer', options, {
				logger,
				reuploadRequest: reuploadToFreshPath
			})

			expect(ranges).toEqual(['bytes=16-', 'bytes=16-'])
			expect(startByteReads).toBe(1)
			expect(buffer).toEqual(plaintext.subarray(32))
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('does not ask for a reupload on other failures', async () => {
		const fetchSpy = mockCdn(500)
		const reuploadRequest = jest.fn(reuploadToFreshPath)
		try {
			await expect(downloadMediaMessage(makeMessage(), 'buffer', {}, { logger, reuploadRequest })).rejects.toThrow(
				'Failed to fetch stream'
			)
			expect(reuploadRequest).not.toHaveBeenCalled()
		} finally {
			fetchSpy.mockRestore()
		}
	})
})

describe('media retry key', () => {
	const mediaKey = randomBytes(32)
	const msgId = '3EB0C0FFEE0123456789'
	// the phone derives the key with HKDF-SHA256 over the raw media key
	const retryKey = Buffer.from(hkdfSync('sha256', mediaKey, Buffer.alloc(0), 'WhatsApp Media Retry Notification', 32))
	// a message stored as JSON carries its bytes fields as base64 strings
	const storedMediaKey = mediaKey.toString('base64')

	const phoneAnswer = () => {
		const iv = randomBytes(12)
		const plaintext = proto.MediaRetryNotification.encode({
			stanzaId: msgId,
			directPath: FRESH_PATH,
			result: proto.MediaRetryNotification.ResultType.SUCCESS
		}).finish()
		return { ciphertext: aesEncryptGCM(plaintext, retryKey, iv, Buffer.from(msgId)), iv }
	}

	it.each([
		['bytes', mediaKey],
		['a base64 string', storedMediaKey],
		['a data URI base64 string', `data:;base64,${storedMediaKey}`]
	])('decrypts the phone answer with the media key as %s', (_, key) => {
		expect(decryptMediaRetryData(phoneAnswer(), key, msgId).directPath).toBe(FRESH_PATH)
	})

	it('encrypts the retry request with a base64 string media key', () => {
		const key = { remoteJid: '1234567890@s.whatsapp.net', fromMe: false, id: msgId }
		const node = encryptMediaRetryRequest(key, storedMediaKey, '1111111111:1@s.whatsapp.net')

		const encrypt = getBinaryNodeChild(node, 'encrypt')!
		const encP = getBinaryNodeChild(encrypt, 'enc_p') as BinaryNode & { content: Uint8Array }
		const encIv = getBinaryNodeChild(encrypt, 'enc_iv') as BinaryNode & { content: Uint8Array }
		const receipt = proto.ServerErrorReceipt.decode(
			aesDecryptGCM(encP.content, retryKey, encIv.content, Buffer.from(msgId))
		)
		expect(receipt.stanzaId).toBe(msgId)
	})
})
