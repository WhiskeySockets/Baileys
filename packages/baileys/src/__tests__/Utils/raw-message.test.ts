import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import Long from 'long'
import { proto } from 'protococktail'
import { Readable } from 'stream'
import type { RawMessage, WAMediaUploadFunction } from '../../Types'
import { generateWAMessage, generateWAMessageContent } from '../../Utils/messages'
import { rememberUploads } from '../../Utils/sent-uploads'
import { ftyp, mp4Box, mvhd, tkhd, trak } from '../TestUtils/mp4'

const file = Buffer.from('photo')
const upload = jest.fn<WAMediaUploadFunction>(async (_, { mediaType }) => ({
	mediaUrl: `https://example.test/${mediaType}`,
	directPath: `/${mediaType}`
}))
const build = (raw: RawMessage) => generateWAMessageContent({ raw }, { upload })
const jid = '12345@s.whatsapp.net'
const userJid = '54321@s.whatsapp.net'

describe('raw messages', () => {
	beforeEach(() => upload.mockClear())

	it('uploads a header inside a wrapper without reusing stale file fields or changing the input', async () => {
		const image = {
			upload: file,
			caption: 'Hi',
			mimetype: 'image/png',
			contextInfo: { isForwarded: true },
			jpegThumbnail: 'YWJj',
			directPath: '/old',
			url: 'old',
			mediaKey: Buffer.alloc(32),
			fileLength: 88,
			fileSha256: 'YWJj',
			scanLengths: [5],
			thumbnailDirectPath: '/old-thumb'
		}
		const raw = { viewOnceMessage: { message: { interactiveMessage: { header: { imageMessage: image } } } } }
		const before = JSON.stringify(raw)
		const result = await build(raw)
		const sent = result.viewOnceMessage?.message?.interactiveMessage?.header?.imageMessage
		expect(sent).toMatchObject({
			caption: 'Hi',
			mimetype: 'image/png',
			contextInfo: { isForwarded: true },
			url: 'https://example.test/image',
			directPath: '/image',
			scanLengths: []
		})
		expect(Number(sent?.fileLength)).toBe(file.length)
		expect(sent?.fileSha256).toEqual(createHash('sha256').update(file).digest())
		expect(sent?.mediaKey).toHaveLength(32)
		expect(sent?.mediaKey).not.toEqual(image.mediaKey)
		expect(sent?.fileEncSha256).toHaveLength(32)
		expect(sent?.thumbnailDirectPath).toBeFalsy()
		expect(sent?.jpegThumbnail).toEqual(Buffer.from('abc'))
		expect(sent).not.toHaveProperty('upload')
		expect(JSON.stringify(raw)).toBe(before)
	})

	it('uploads carousel cards, a template header and a captioned document', async () => {
		const video = Buffer.concat([
			ftyp(),
			mp4Box('mdat', Buffer.alloc(128)),
			mp4Box('moov', mvhd({ timescale: 1000, duration: 3400 }), trak(tkhd({ width: 640, height: 480 }), 'vide'))
		])
		const { interactiveMessage } = await build({
			interactiveMessage: {
				carouselMessage: {
					cards: [
						{ header: { videoMessage: { upload: video, jpegThumbnail: 'YWJj' } } },
						{ header: { imageMessage: { upload: file, jpegThumbnail: 'YWJj' } } }
					]
				}
			}
		})
		const cards = interactiveMessage?.carouselMessage?.cards
		expect(cards?.[0]?.header?.videoMessage).toMatchObject({
			directPath: '/video',
			width: 640,
			height: 480,
			seconds: 4
		})
		expect(cards?.[1]?.header?.imageMessage?.directPath).toBe('/image')
		const { templateMessage } = await build({
			templateMessage: { hydratedTemplate: { imageMessage: { upload: file, jpegThumbnail: 'YWJj' } } }
		})
		expect(templateMessage?.hydratedTemplate?.imageMessage?.directPath).toBe('/image')
		const documentMessage = { upload: { stream: Readable.from([file]) }, caption: 'File', fileName: 'demo.pdf' }
		const { ephemeralMessage } = await build({
			ephemeralMessage: { message: { documentWithCaptionMessage: { message: { documentMessage } } } }
		})
		expect(ephemeralMessage?.message?.documentWithCaptionMessage?.message?.documentMessage).toMatchObject({
			directPath: '/document',
			caption: 'File',
			fileName: 'demo.pdf'
		})
		expect(upload).toHaveBeenCalledTimes(4)
	})

	it('prepares both files in a sound sticker and preserves a video note', async () => {
		const { stickerMessage } = await build({
			stickerMessage: {
				upload: file,
				audioMessage: { upload: { url: 'data:audio/mp4;base64,YWJj' }, mimetype: 'audio/mp4', seconds: 2 }
			}
		})
		expect(stickerMessage).toMatchObject({ directPath: '/sticker', audioMessage: { directPath: '/audio', seconds: 2 } })
		const { ptvMessage, videoMessage } = await build({
			ptvMessage: { upload: file, width: 12, height: 12, seconds: 2, jpegThumbnail: 'YWJj' }
		})
		expect(ptvMessage).toMatchObject({ directPath: '/video', seconds: 2 })
		expect(videoMessage).toBeFalsy()
	})

	it('copies received instances, including their context and bytes, before adding a quote or timer', async () => {
		const raw = proto.Message.fromObject({
			imageMessage: { directPath: '/original', mediaKey: file, contextInfo: { isForwarded: true } }
		})
		const before = proto.Message.encode(raw).finish()
		const quoted = { key: { id: 'quote', remoteJid: jid }, message: { conversation: 'hello' } }
		const sent = await generateWAMessage(jid, { raw }, { userJid, upload, quoted, ephemeralExpiration: 42 })
		expect(sent.message?.imageMessage?.contextInfo).toMatchObject({
			isForwarded: true,
			stanzaId: 'quote',
			expiration: 42
		})
		expect(sent.message?.imageMessage?.mediaKey).not.toBe(file)
		const { messageContextInfo, ...content } = await build(raw)
		expect(messageContextInfo?.messageSecret).toHaveLength(32)
		expect(proto.Message.encode(content).finish()).toEqual(before)
		expect(proto.Message.encode(raw).finish()).toEqual(before)
		expect(upload).not.toHaveBeenCalled()
	})

	it('adds a secret where the other kinds of content get one', async () => {
		expect((await build({ conversation: 'hi' })).messageContextInfo?.messageSecret).toHaveLength(32)
		const reaction = await build({ reactionMessage: { key: { id: 'a', remoteJid: jid }, text: 'x' } })
		expect(reaction.messageContextInfo).toBeFalsy()
	})

	it('accepts enum names, int64 strings and BufferJSON without changing a supplied secret', async () => {
		const result = await build({
			pollCreationMessageV6: { pollType: 'QUIZ', name: 'Quiz' },
			messageContextInfo: { messageSecret: { type: 'Buffer', data: Buffer.alloc(32, 1).toString('base64') } }
		})
		expect(result.pollCreationMessageV6?.pollType).toBe(proto.Message.PollType.QUIZ)
		expect(result.messageContextInfo?.messageSecret).toEqual(Buffer.alloc(32, 1))
		const { imageMessage } = await build({
			imageMessage: {
				fileLength: '9007199254740993',
				mediaKeyTimestamp: 24,
				fileSha256: 'YWJj',
				mediaKey: { type: 'Buffer', data: [1, 2] }
			}
		})
		expect(imageMessage?.fileLength?.toString()).toBe('9007199254740993')
		expect(Number(imageMessage?.mediaKeyTimestamp)).toBe(24)
		expect(imageMessage?.fileSha256).toEqual(Buffer.from('abc'))
		expect(imageMessage?.mediaKey).toEqual(Buffer.from([1, 2]))
	})

	it.each([
		[{}, 'no content'],
		[{ messageContextInfo: { messageSecret: file } }, 'no content'],
		[{ ephemeralMessage: { message: {} } }, 'no content'],
		[{ interactiveMessage: { header: { imageMesage: {} } } }, 'interactiveMessage.header.imageMesage'],
		[{ extendedTextMessage: { upload: file } }, 'extendedTextMessage.upload'],
		[{ imageMessage: { upload: { path: 'photo' } } }, 'imageMessage.upload'],
		[{ protocolMessage: { type: 'NOT_A_TYPE' } }, 'protocolMessage.type'],
		[{ imageMessage: { viewOnce: 'false' } }, 'imageMessage.viewOnce'],
		[{ imageMessage: { width: 'oops' } }, 'imageMessage.width'],
		[{ imageMessage: { width: -1 } }, 'imageMessage.width'],
		[{ imageMessage: { fileLength: 'oops' } }, 'imageMessage.fileLength'],
		[{ conversation: 5 }, 'conversation'],
		[{ imageMessage: { fileLength: { low: -1, high: -1 } } }, 'imageMessage.fileLength'],
		[{ imageMessage: { fileLength: { low: 34, high: 0, unsigned: 'no' } } }, 'imageMessage.fileLength.unsigned'],
		[{ imageMessage: { fileLength: { low: 34, high: 0, unsigned: true, typo: 1 } } }, 'imageMessage.fileLength.typo'],
		[{ imageMessage: { scanLengths: [1, 'oops'] } }, 'imageMessage.scanLengths[1]'],
		[{ imageMessage: { upload: file, jpegThumbnail: { type: 'Buffer', data: ['oops'] } } }, 'Invalid raw message'],
		[{ imageMessage: { upload: file, jpegThumbnail: { type: 'Buffer', data: [1, 256] } } }, 'Invalid raw message']
	] as const)('rejects invalid input %j', async (raw, reason) => {
		await expect(build(raw as RawMessage)).rejects.toMatchObject({
			message: expect.stringContaining(reason),
			output: { statusCode: 400 }
		})
		expect(upload).not.toHaveBeenCalled()
	})

	it('accepts numbers as text and enum names whose value is 0', async () => {
		const { protocolMessage } = await build({ protocolMessage: { type: 'REVOKE', key: { id: 'a' } } })
		expect(protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.REVOKE)
		const { imageMessage, locationMessage } = await build({
			imageMessage: { width: '12', fileLength: '34', scanLengths: ['5'] },
			locationMessage: { degreesLatitude: -23.55, degreesLongitude: '46.63' }
		})
		expect(imageMessage).toMatchObject({ width: 12, scanLengths: [5] })
		expect(Number(imageMessage?.fileLength)).toBe(34)
		expect(locationMessage).toMatchObject({ degreesLatitude: -23.55, degreesLongitude: 46.63 })
	})

	it.each(['viewOnceMessage', 'viewOnceMessageV2'] as const)('uploads media inside %s on its own', async wrapper => {
		const image = Buffer.from(`image for ${wrapper}`)
		const own = jest.fn<WAMediaUploadFunction>(upload)
		rememberUploads(own)
		const make = (raw: RawMessage) => generateWAMessageContent({ raw }, { upload: own, jid })
		await make({ imageMessage: { upload: image } })
		await make({ imageMessage: { upload: image } })
		expect(own).toHaveBeenCalledTimes(1)
		const sent = await make({ [wrapper]: { message: { imageMessage: { upload: image } } } })
		expect(own).toHaveBeenCalledTimes(2)
		expect(sent[wrapper]?.message?.imageMessage?.viewOnce).toBe(true)
	})

	it('accepts Long values of either sign type, but no negative size', async () => {
		for (const fileLength of [Long.fromNumber(34), Long.fromNumber(34, true), { low: 34, high: 0 } as Long]) {
			const { imageMessage } = await build({ imageMessage: { fileLength } })
			expect(Number(imageMessage?.fileLength)).toBe(34)
		}

		await expect(build({ imageMessage: { fileLength: Long.fromNumber(-1) } })).rejects.toThrow(
			'imageMessage.fileLength'
		)
	})

	it('applies the background and font of a text status', async () => {
		const options = { upload, backgroundColor: '#112233', font: 2 }
		for (const raw of [{ conversation: 'Hi' }, { extendedTextMessage: { text: 'Hi' } }]) {
			const sent = await generateWAMessageContent({ raw }, options)
			expect(sent.extendedTextMessage).toMatchObject({ text: 'Hi', backgroundArgb: 0xff112233, font: 2 })
			expect(sent.conversation).toBeFalsy()
		}
	})

	it('checks later cards before uploading the first', async () => {
		const cards = [{ header: { imageMessage: { upload: file } } }, { body: { text: 'Hi', typo: true } }]
		await expect(build({ interactiveMessage: { carouselMessage: { cards } } })).rejects.toThrow(
			'interactiveMessage.carouselMessage.cards[1].body.typo'
		)
		expect(upload).not.toHaveBeenCalled()
	})
})
