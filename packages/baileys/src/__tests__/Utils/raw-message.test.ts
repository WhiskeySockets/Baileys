import { jest } from '@jest/globals'
import { createDecipheriv, createHash } from 'crypto'
import { readFileSync } from 'fs'
import Long from 'long'
import { proto } from 'protococktail'
import sharp from 'sharp'
import { Readable } from 'stream'
import type { RawMessage, WAMediaUpload, WAMediaUploadFunction } from '../../Types'
import { generateWAMessage, generateWAMessageContent } from '../../Utils/messages'
import { getMediaKeys } from '../../Utils/messages-media'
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
		const raw = { ephemeralMessage: { message: { interactiveMessage: { header: { imageMessage: image } } } } }
		const before = JSON.stringify(raw)
		const result = await build(raw)
		const sent = result.ephemeralMessage?.message?.interactiveMessage?.header?.imageMessage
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
		[
			{ imageMessage: { upload: file, jpegThumbnail: { type: 'Buffer', data: ['oops'] } } },
			'imageMessage.jpegThumbnail'
		],
		[
			{ imageMessage: { upload: file, jpegThumbnail: { type: 'Buffer', data: [1, 256] } } },
			'imageMessage.jpegThumbnail'
		],
		[{ imageMessage: { upload: file, width: 1.9 } }, 'imageMessage.width'],
		[{ imageMessage: { upload: file, width: '1.9' } }, 'imageMessage.width'],
		[{ imageMessage: { upload: file, mediaKeyTimestamp: 1.9 } }, 'imageMessage.mediaKeyTimestamp'],
		[{ imageMessage: { upload: file, scansSidecar: [1, 256] } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: file, scansSidecar: [1.5] } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: file, scansSidecar: { length: 5 } } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: file, scansSidecar: 'YW=j' } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: file, scansSidecar: { type: 'Buffer', data: '%%%' } } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: file, scansSidecar: { type: 'Buffer', data: 5 } } }, 'imageMessage.scansSidecar'],
		[{ imageMessage: { upload: { type: 'Buffer', data: 'YWJjZ' } } }, 'imageMessage.upload'],
		[
			{
				imageMessage: { upload: file },
				interactiveMessage: {
					carouselMessage: { cards: [{ header: { jpegThumbnail: { type: 'Buffer', data: 'a b' } } }] }
				}
			},
			'interactiveMessage.carouselMessage.cards[0].header.jpegThumbnail'
		]
	] as const)('rejects invalid input %j', async (raw, reason) => {
		await expect(build(raw as RawMessage)).rejects.toMatchObject({
			message: expect.stringContaining(reason),
			output: { statusCode: 400 }
		})
		expect(upload).not.toHaveBeenCalled()
	})

	it('accepts bytes in every form that keeps their value', async () => {
		const bytes = Buffer.from([251, 255, 1, 2])
		const base64 = bytes.toString('base64')
		const forms = [
			new Uint8Array(bytes),
			[...bytes],
			base64,
			bytes.toJSON(),
			{ type: 'Buffer', data: base64 },
			{ type: 'Buffer', data: bytes.toString('base64url') }
		]
		for (const mediaKey of forms) {
			const { imageMessage } = await build({ imageMessage: { mediaKey } } as RawMessage)
			expect(Buffer.from(imageMessage!.mediaKey!).toString('base64')).toBe(base64)
			expect(imageMessage!.mediaKey).toBeInstanceOf(Uint8Array)
		}
	})

	it('decodes base64url in byte fields only', async () => {
		const bytes = Buffer.from([251, 255, 1, 2])
		const text = bytes.toString('base64url')
		expect(text).toBe('-_8BAg')
		const raw = {
			imageMessage: { mediaKey: text, caption: text, contextInfo: { stanzaId: text, mentionedJid: [text] } },
			protocolMessage: { type: 'MESSAGE_EDIT', timestampMs: '-5', key: { id: text } },
			interactiveMessage: { carouselMessage: { cards: [{ header: { title: text, jpegThumbnail: text } }] } },
			messageHistoryBundle: { mediaKey: '-_8BAg==' },
			pollUpdateMessage: { vote: { encPayload: text } },
			messageContextInfo: {
				messageSecret: text,
				botMetadata: { verificationMetadata: { proofs: [{ certificateChain: [text, 'YWJj'] }] } }
			}
		}
		const before = structuredClone(raw)
		const sent = await build(raw as RawMessage)
		const card = sent.interactiveMessage?.carouselMessage?.cards?.[0]?.header
		for (const value of [
			sent.imageMessage?.mediaKey,
			card?.jpegThumbnail,
			sent.messageHistoryBundle?.mediaKey,
			sent.pollUpdateMessage?.vote?.encPayload,
			sent.messageContextInfo?.messageSecret
		]) {
			expect(value).toEqual(bytes)
		}

		const [proof] = sent.messageContextInfo?.botMetadata?.verificationMetadata?.proofs ?? []
		expect(proof?.certificateChain).toEqual([bytes, Buffer.from('abc')])
		expect(card?.title).toBe(text)
		expect(sent.imageMessage).toMatchObject({ caption: text, contextInfo: { stanzaId: text, mentionedJid: [text] } })
		expect(sent.protocolMessage).toMatchObject({
			type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
			key: { id: text }
		})
		expect(Number(sent.protocolMessage?.timestampMs)).toBe(-5)
		expect(raw).toEqual(before)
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

	describe('view-once media', () => {
		const old = {
			thumbnailDirectPath: '/old',
			thumbnailSha256: 'YWJj',
			thumbnailEncSha256: 'YWJj'
		}
		const wrap: [string, (message: RawMessage) => RawMessage][] = [
			['the viewOnce flag', ({ imageMessage }) => ({ imageMessage: { ...imageMessage, viewOnce: true } })],
			['viewOnceMessage', message => ({ viewOnceMessage: { message } })],
			['viewOnceMessageV2', message => ({ viewOnceMessageV2: { message } })],
			['viewOnceMessageV2Extension', message => ({ viewOnceMessageV2Extension: { message } })],
			[
				'a wrapper around a header',
				message => ({ viewOnceMessage: { message: { interactiveMessage: { header: message } } } })
			]
		]
		const open = (message: proto.IMessage): proto.Message.IImageMessage => {
			const inner = (message.viewOnceMessage ?? message.viewOnceMessageV2 ?? message.viewOnceMessageV2Extension)
				?.message
			return (inner?.interactiveMessage?.header ?? inner ?? message).imageMessage!
		}

		it.each(wrap)('is uploaded without a thumbnail with %s', async (_, wrapped) => {
			for (const given of ['bytes', 'file']) {
				const read = jest.fn()
				const stream = new Readable({
					read() {
						read()
						this.push(null)
					}
				})
				const jpegThumbnail = given === 'bytes' ? 'YWJj' : { upload: { stream } }
				const image = { upload: file, caption: 'Hi', width: 1, height: 1, jpegThumbnail, ...old }
				const sent = open(await build(wrapped({ imageMessage: image })))
				expect(sent).toMatchObject({ directPath: '/image', caption: 'Hi', viewOnce: true })
				for (const field of ['jpegThumbnail', ...Object.keys(old)]) {
					expect([field, sent[field as keyof typeof sent] || undefined]).toEqual([field, undefined])
				}

				expect(read).not.toHaveBeenCalled()
			}
		})

		it.each(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'] as const)(
			'stays view-once inside %s when the flag says otherwise',
			async wrapper => {
				for (const viewOnce of [false, null]) {
					const raw = { [wrapper]: { message: { imageMessage: { upload: file, viewOnce } } } }
					expect(open(await build(raw)).viewOnce).toBe(true)
				}

				const { imageMessage } = await build({ imageMessage: { upload: file, viewOnce: false } })
				expect(imageMessage?.viewOnce).toBe(false)
			}
		)

		it('makes no thumbnail for a file that WhatsApp has already', async () => {
			const jpegThumbnail = {
				upload: await sharp({ create: { width: 9, height: 9, channels: 3, background: '#c81e1e' } })
					.png()
					.toBuffer()
			}
			const { imageMessage } = await build({ imageMessage: { directPath: '/mine', viewOnce: true, jpegThumbnail } })
			expect(imageMessage).toMatchObject({ directPath: '/mine', viewOnce: true })
			expect(imageMessage?.jpegThumbnail).toBeFalsy()
		})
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

	describe('interactive headers', () => {
		const image = { upload: file, jpegThumbnail: 'YWJj', width: 1, height: 1 }
		const headerOf = async (header: object) =>
			(await build({ interactiveMessage: { header } } as RawMessage)).interactiveMessage!.header!

		it.each([
			['imageMessage', image],
			['videoMessage', { ...image, seconds: 1 }],
			['documentMessage', { upload: file, mimetype: 'application/pdf' }],
			['locationMessage', { degreesLatitude: 1, degreesLongitude: 2 }],
			['productMessage', { product: { productId: '1', productImage: image }, businessOwnerJid: jid }]
		])('marks a header with %s as one with media', async (name, media) => {
			expect(await headerOf({ [name]: media })).toMatchObject({ hasMediaAttachment: true, [name]: {} })
			expect((await headerOf({ [name]: media, hasMediaAttachment: null })).hasMediaAttachment).toBe(true)
			expect((await headerOf({ [name]: media, hasMediaAttachment: false })).hasMediaAttachment).toBe(false)
		})

		it.each([{ title: 'Hi' }, { jpegThumbnail: 'YWJj' }])('leaves the mark out for %j', async header => {
			expect((await headerOf(header)).hasMediaAttachment).toBeNull()
		})

		it('marks carousel cards and headers inside wrappers', async () => {
			const cards = [{ header: { imageMessage: image } }, { header: { title: 'Hi' } }]
			const { viewOnceMessage } = await build({
				viewOnceMessage: { message: { interactiveMessage: { carouselMessage: { cards } } } }
			})
			const sent = viewOnceMessage?.message?.interactiveMessage?.carouselMessage?.cards
			expect(sent?.map(card => card.header?.hasMediaAttachment)).toEqual([true, null])
			expect(cards[0]?.header).not.toHaveProperty('hasMediaAttachment')
		})

		it('uploads the image of a product', async () => {
			const { productMessage } = await headerOf({
				productMessage: { product: { productId: '1', productImage: image } }
			})
			expect(productMessage?.product).toMatchObject({ productId: '1', productImage: { directPath: '/image' } })
		})

		it.each([
			{ imageMessage: image, videoMessage: image },
			{ documentMessage: { upload: file }, locationMessage: { degreesLatitude: 1 } },
			{ productMessage: { product: { productImage: image } }, imageMessage: image },
			{ imageMessage: image, jpegThumbnail: 'YWJj' },
			{ imageMessage: image, jpegThumbnail: { upload: file } }
		])('refuses two kinds of media before uploading: %j', async header => {
			const cards = [{ header: { imageMessage: image } }, { header }]
			for (const raw of [{ header }, { carouselMessage: { cards } }]) {
				await expect(build({ interactiveMessage: raw } as RawMessage)).rejects.toMatchObject({
					message: expect.stringMatching(/only one kind of media.*header$/),
					output: { statusCode: 400 }
				})
			}

			expect(upload).not.toHaveBeenCalled()
		})
	})

	describe('thumbnails from a file', () => {
		const makePicture = (width: number, height: number) =>
			sharp({ create: { width, height, channels: 3, background: '#c81e1e' } })
				.png()
				.toBuffer()
		const sizeOf = async (thumbnail: Uint8Array | null | undefined) => {
			const { format, width, height } = await sharp(thumbnail!).metadata()
			return [format, width, height]
		}

		const uploaded = new Map<string, Buffer>()
		const keep = jest.fn<WAMediaUploadFunction>(async (path, { mediaType }) => {
			uploaded.set(mediaType, readFileSync(path))
			return { mediaUrl: `https://example.test/${mediaType}`, directPath: `/${mediaType}` }
		})
		const decrypt = async (type: 'thumbnail-link' | 'thumbnail-document', key: Uint8Array | null | undefined) => {
			const { cipherKey, iv } = await getMediaKeys(key, type)
			const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
			return Buffer.concat([decipher.update(uploaded.get(type)!.subarray(0, -10)), decipher.final()])
		}

		const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()

		beforeEach(() => {
			uploaded.clear()
			keep.mockClear()
		})

		it('makes one of at most 192 pixels for a header and a location, without an upload', async () => {
			const picture = await makePicture(800, 400)
			const raw = {
				interactiveMessage: { header: { jpegThumbnail: { upload: picture } } },
				locationMessage: { degreesLatitude: 1, jpegThumbnail: { upload: { stream: Readable.from([picture]) } } }
			}
			const { interactiveMessage, locationMessage } = await build(raw)
			expect(await sizeOf(interactiveMessage?.header?.jpegThumbnail)).toEqual(['jpeg', 192, 96])
			expect(await sizeOf(locationMessage?.jpegThumbnail)).toEqual(['jpeg', 192, 96])
			expect(upload).not.toHaveBeenCalled()
			expect(raw.interactiveMessage.header.jpegThumbnail.upload).toBe(picture)
		})

		it('gives a link preview a small one and uploads the image for the large one', async () => {
			const picture = await makePicture(800, 400)
			const mediaCache = { get: jest.fn(), set: jest.fn(), del: jest.fn(), flushAll: jest.fn() }
			const { extendedTextMessage } = await generateWAMessageContent(
				{
					raw: {
						extendedTextMessage: {
							text: 'https://example.test',
							matchedText: 'https://example.test',
							title: 'Example',
							jpegThumbnail: { upload: picture },
							thumbnailDirectPath: '/old',
							mediaKey: 'YWJj'
						}
					}
				},
				{ upload: keep, jid, mediaCache: mediaCache as never }
			)
			expect(extendedTextMessage).toMatchObject({
				title: 'Example',
				thumbnailDirectPath: '/thumbnail-link',
				thumbnailWidth: 800,
				thumbnailHeight: 400,
				thumbnailSha256: sha256(picture),
				thumbnailEncSha256: sha256(uploaded.get('thumbnail-link')!)
			})
			expect(Number(extendedTextMessage?.mediaKeyTimestamp)).toBeGreaterThan(0)
			expect(await decrypt('thumbnail-link', extendedTextMessage?.mediaKey)).toEqual(picture)
			expect(await sizeOf(extendedTextMessage?.jpegThumbnail)).toEqual(['jpeg', 32, 16])
			expect(mediaCache.set).not.toHaveBeenCalled()
		})

		it.each([
			['that is uploaded', { upload: file }],
			['that WhatsApp has already', { directPath: '/document', mediaKey: Buffer.alloc(32, 7) }]
		])('makes both previews of a document %s', async (_, fields) => {
			const documentMessage = {
				...fields,
				mimetype: 'application/pdf',
				jpegThumbnail: { upload: await makePicture(800, 400) },
				thumbnailWidth: 1
			}
			const { interactiveMessage } = await generateWAMessageContent(
				{ raw: { interactiveMessage: { header: { documentMessage } } } },
				{ upload: keep, jid }
			)
			const sent = interactiveMessage?.header?.documentMessage
			expect(sent).toMatchObject({
				directPath: '/document',
				thumbnailDirectPath: '/thumbnail-document',
				thumbnailWidth: 480,
				thumbnailHeight: 240
			})
			expect(await sizeOf(await decrypt('thumbnail-document', sent?.mediaKey))).toEqual(['jpeg', 480, 240])
			expect(await sizeOf(sent?.jpegThumbnail)).toEqual(['jpeg', 64, 32])
		})

		it('replaces the thumbnail of an image, uploaded or not', async () => {
			const { imageMessage } = await build({
				imageMessage: { upload: await makePicture(50, 50), jpegThumbnail: { upload: await makePicture(100, 20) } }
			})
			expect(imageMessage).toMatchObject({ directPath: '/image', width: 50, height: 50 })
			expect(await sizeOf(imageMessage?.jpegThumbnail)).toEqual(['jpeg', 100, 20])
			const jpegThumbnail = { upload: await makePicture(100, 20) }
			const sent = await build({ imageMessage: { upload: undefined, directPath: '/mine', jpegThumbnail } })
			expect(sent.imageMessage?.directPath).toBe('/mine')
			expect(await sizeOf(sent.imageMessage?.jpegThumbnail)).toEqual(['jpeg', 100, 20])
		})

		it('uploads nothing extra in a channel', async () => {
			const jpegThumbnail = { upload: await makePicture(800, 400) }
			const { extendedTextMessage } = await generateWAMessageContent(
				{ raw: { extendedTextMessage: { text: 'a.test', matchedText: 'a.test', jpegThumbnail } } },
				{ upload: keep, jid: '123@newsletter' }
			)
			expect(await sizeOf(extendedTextMessage?.jpegThumbnail)).toEqual(['jpeg', 192, 96])
			expect(extendedTextMessage?.thumbnailDirectPath).toBeFalsy()
			expect(keep).not.toHaveBeenCalled()
		})

		it('sends the message without the thumbnail when the image cannot be read', async () => {
			const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn(), trace: jest.fn() }
			const jpegThumbnail = { upload: file }
			const sent = await generateWAMessageContent(
				{
					raw: {
						locationMessage: { degreesLatitude: 1, jpegThumbnail },
						extendedTextMessage: { text: 'Hi', jpegThumbnail, thumbnailDirectPath: '/old', mediaKey: 'YWJj' }
					}
				},
				{ upload: keep, logger: logger as never }
			)
			expect(sent.locationMessage?.jpegThumbnail).toBeFalsy()
			expect(sent.extendedTextMessage?.text).toBe('Hi')
			for (const field of ['jpegThumbnail', 'thumbnailDirectPath', 'mediaKey'] as const) {
				expect(sent.extendedTextMessage?.[field]).toBeFalsy()
			}

			expect(logger.warn).toHaveBeenCalledTimes(2)
		})

		it.each<[object, string]>([
			[{ locationMessage: { jpegThumbnail: { upload: { path: 'x' } } } }, 'locationMessage.jpegThumbnail.upload'],
			[{ locationMessage: { jpegThumbnail: { upload: file, typo: 1 } } }, 'locationMessage.jpegThumbnail.typo'],
			[{ contactMessage: { jpegThumbnail: { upload: file } } }, 'contactMessage.jpegThumbnail'],
			[{ locationMessage: { name: { upload: file } } }, 'locationMessage.name']
		])('refuses a wrong one before the first upload: %j', async (raw, path) => {
			await expect(build({ imageMessage: { upload: file }, ...raw } as RawMessage)).rejects.toMatchObject({
				message: expect.stringContaining(path),
				output: { statusCode: 400 }
			})
			expect(upload).not.toHaveBeenCalled()
		})

		it('is typed on every jpegThumbnail and nowhere else', () => {
			const picture: WAMediaUpload = { url: './map.jpg' }
			const raw: RawMessage = {
				locationMessage: { jpegThumbnail: { upload: picture } },
				// @ts-expect-error other bytes can't be made from an image
				imageMessage: { mediaKey: { upload: picture } }
			}
			expect(raw).toBeTruthy()
		})
	})
})
