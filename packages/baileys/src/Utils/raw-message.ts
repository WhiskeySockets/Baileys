import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import { Readable } from 'stream'
import type { AnyMediaMessageContent, RawMessage, WAMediaUpload } from '../Types'
import { largeThumbnailFields } from './document-preview'

type Fields = Record<string, unknown>
type PrepareMedia = (media: AnyMediaMessageContent & { previewImage?: WAMediaUpload }) => Promise<proto.IMessage>
/** Makes the fields of a thumbnail. `message` still has its old ones */
type PrepareThumbnail = (image: WAMediaUpload, message: object) => Promise<Fields | undefined>

const invalid = (path: string) => new Boom(`Unknown or invalid raw message field: ${path}`, { statusCode: 400 })

// Buffer.from makes bytes of anything, and skips what isn't base64.
const isByteArray = (value: unknown): value is number[] =>
	Array.isArray(value) && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
const isBase64 = (value: string) =>
	/^[\w+/-]*={0,2}$/.test(value) && (value.endsWith('=') ? value.length % 4 === 0 : value.length % 4 !== 1)

// fromObject returns existing protobuf instances (including nested ones) by reference.
const copy = (value: unknown, path = '', upload = false): unknown => {
	if (!value || typeof value !== 'object') return value
	if (value instanceof Uint8Array) return upload ? value : Buffer.from(value)
	if (Array.isArray(value)) return value.map((item, index) => copy(item, `${path}[${index}]`))
	if ('type' in value && value.type === 'Buffer' && 'data' in value && Object.keys(value).length === 2) {
		if (typeof value.data === 'string' && isBase64(value.data)) return Buffer.from(value.data, 'base64')
		if (isByteArray(value.data)) return Buffer.from(value.data)
		throw invalid(path)
	}

	if (upload) return value
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, copy(item, path ? `${path}.${key}` : key, key === 'upload')])
	)
}

/**
 * protobufjs doesn't read base64url, and only it knows which fields hold bytes. It keeps a String object in those
 * and makes text of it elsewhere. An enum name such as `MESSAGE_EDIT` looks like base64url too.
 */
const decodeBase64Url = (source: Fields) => {
	const found: { holder: Fields; key: string; text: string; path: string[] }[] = []
	const search = (holder: Fields, path: string[]) => {
		for (const [key, value] of Object.entries(holder)) {
			if (key === 'upload' || value instanceof Uint8Array) continue
			if (typeof value === 'string' && /[-_]/.test(value) && isBase64(value)) {
				found.push({ holder, key, text: value, path: [...path, key] })
			} else if (value && typeof value === 'object') {
				search(value as Fields, [...path, key])
			}
		}
	}

	search(source, [])
	if (!found.length) return

	for (const { holder, key, text } of found) holder[key] = Object(text)
	const probe: unknown = proto.Message.fromObject(source)
	for (const { holder, key, text, path } of found) {
		const converted = path.reduce((value, name) => (value as Fields | undefined)?.[name], probe)
		holder[key] = converted === holder[key] ? Buffer.from(text, 'base64') : text
	}
}

const isUpload = (value: unknown): value is WAMediaUpload => {
	if (Buffer.isBuffer(value)) return true
	if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return false
	if ('stream' in value) return value.stream instanceof Readable
	return 'url' in value && (value.url instanceof URL || (typeof value.url === 'string' && !!value.url))
}

const mediaType = (value: object) => {
	if (value instanceof proto.Message.ImageMessage) return 'image'
	if (value instanceof proto.Message.VideoMessage) return 'video'
	if (value instanceof proto.Message.AudioMessage) return 'audio'
	if (value instanceof proto.Message.DocumentMessage) return 'document'
	if (value instanceof proto.Message.StickerMessage) return 'sticker'
}

// These identify a particular upload, even when replacing a file in a received message.
const fileFields = new Set<string>([
	'url',
	'directPath',
	'mediaKey',
	'mediaKeyTimestamp',
	'fileSha256',
	'fileEncSha256',
	'fileLength',
	...largeThumbnailFields,
	'midQualityFileSha256',
	'midQualityFileEncSha256',
	'staticUrl',
	'metadataUrl',
	'dashManifestUrl',
	'processedVideos',
	'streamingSidecar',
	'firstFrameSidecar',
	'firstFrameLength',
	'scansSidecar',
	'scanLengths',
	'firstScanSidecar',
	'firstScanLength'
])

/** The media of an interactive header. They share a oneof, so receivers keep only the last one. */
const headerMedia = [
	'documentMessage',
	'imageMessage',
	'videoMessage',
	'locationMessage',
	'productMessage',
	'jpegThumbnail'
]

const viewOnceWrappers = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'])

const preparationFields = new Set([
	'mimetype',
	'ptt',
	'seconds',
	'waveform',
	'gifPlayback',
	'viewOnce',
	'isAnimated',
	'fileName',
	'jpegThumbnail',
	'height',
	'width'
])

const uploadMedia = async (
	child: Fields,
	type: NonNullable<ReturnType<typeof mediaType>>,
	ptv: boolean,
	viewOnce: boolean,
	upload: WAMediaUpload,
	previewImage: WAMediaUpload | undefined,
	prepare: PrepareMedia
) => {
	const fields = Object.fromEntries(Object.entries(child).filter(([name]) => !fileFields.has(name)))
	if (viewOnce) {
		// A thumbnail would show the media before it is opened.
		delete fields.jpegThumbnail
		// The wrapper wins over a flag that says otherwise.
		delete fields.viewOnce
	}

	// A sticker's sound and other message-specific fields must stay out of the URL cache.
	const options = Object.fromEntries(Object.entries(fields).filter(([name]) => preparationFields.has(name)))
	// The image size is read while making the thumbnail. Keep the caller's thumbnail afterwards.
	if (type === 'image' && (!fields.width || !fields.height)) delete options.jpegThumbnail
	// View-once media never shares an upload with other messages.
	if (viewOnce) options.viewOnce = true
	if (previewImage) options.previewImage = previewImage
	const prepared = await prepare({ ...options, [type]: upload, ptv } as AnyMediaMessageContent)
	const payload = ptv ? prepared.ptvMessage : prepared[`${type}Message` as const]
	if (!payload) throw new Boom('No media returned for raw upload', { statusCode: 502 })
	// A channel upload handle belongs to the prepared object.
	return Object.assign(payload, fields)
}

const replaceThumbnail = async (message: Fields, image: WAMediaUpload, prepare: PrepareThumbnail) => {
	const thumbnail = await prepare(image, message)
	// they describe the old one
	for (const field of largeThumbnailFields) delete message[field]
	if (message instanceof proto.Message.ExtendedTextMessage) {
		// in a text, the key belongs to the thumbnail
		delete message.mediaKey
		delete message.mediaKeyTimestamp
	}

	Object.assign(message, thumbnail)
}

const isField = (message: object, key: string) =>
	Object.prototype.propertyIsEnumerable.call(Object.getPrototypeOf(message), key)

type EnumNames = () => Fields

const enumNames = (message: object): EnumNames => {
	const { toObject } = message.constructor as unknown as { toObject: (message: object, options: object) => Fields }
	return () => toObject(message, { enums: String })
}

/** protobufjs turns the text 'false' into true and other text into 0 instead of refusing it. */
const isSameScalar = (value: unknown, converted: unknown, key: string, names: EnumNames) => {
	if (converted instanceof Uint8Array) return typeof value === 'string' && isBase64(value)
	if (typeof converted === 'string' || typeof converted === 'boolean') return value === converted
	if (typeof value === 'number') return value === Number(String(converted))
	if (typeof value !== 'string' || !value.trim()) return false
	return value === String(converted) || Number(value) === converted || names()[key] === value
}

/** Converts JSON, checks every field and collects uploads without opening any files or streams. */
export const parseRawMessage = (raw: RawMessage, prepare: PrepareMedia, prepareThumbnail: PrepareThumbnail) => {
	let source: Fields
	let message: proto.Message
	try {
		source = copy(raw) as Fields
		decodeBase64Url(source)
		message = proto.Message.fromObject(source)
	} catch (err) {
		if (err instanceof Boom) throw err
		throw new Boom('Invalid raw message', { statusCode: 400, data: err })
	}

	const uploads: (() => Promise<void>)[] = []
	const thumbnails = new Map<object, WAMediaUpload>()
	const addThumbnail = (child: Fields) => {
		const image = thumbnails.get(child)
		if (image) uploads.push(() => replaceThumbnail(child, image, prepareThumbnail))
	}

	const checkHeader = (header: proto.Message.InteractiveMessage.Header, path: string) => {
		const media = headerMedia.filter(
			name => (header as unknown as Fields)[name] || (name === 'jpegThumbnail' && thumbnails.has(header))
		)
		if (media.length > 1) {
			throw new Boom(`A header can carry only one kind of media, not ${media.join(' and ')}: ${path}`, {
				statusCode: 400
			})
		}

		// WA Web ignores the media without it (WAWebParseInteractiveMessageProto). A thumbnail alone doesn't count
		if (media.length && media[0] !== 'jpegThumbnail') header.hasMediaAttachment ??= true
	}

	// protobufjs silently drops unknown fields. Compare against the converted tree, including repeated messages.
	const visit = (input: Fields, target: object, path: string, viewOnce: boolean, names: EnumNames) => {
		const output = target as Fields
		for (const [key, value] of Object.entries(input)) {
			const field = Array.isArray(input) ? `${path}[${key}]` : path ? `${path}.${key}` : key
			const converted = output[key]
			if (value === null || value === undefined) {
				if (!isField(output, key)) throw invalid(field)
				continue
			}

			if (key === 'jpegThumbnail' && typeof value === 'object' && 'upload' in value) {
				if (!isField(output, key)) throw invalid(field)
				const { upload, ...rest } = value
				const [other] = Object.keys(rest)
				if (other) throw invalid(`${field}.${other}`)
				if (upload === undefined) continue
				if (!isUpload(upload)) throw invalid(`${field}.upload`)
				thumbnails.set(output, upload)
				continue
			}

			if (!Object.prototype.hasOwnProperty.call(output, key)) throw invalid(field)
			if (value instanceof Uint8Array && !(converted instanceof Uint8Array)) throw invalid(field)
			if (value instanceof Uint8Array) continue
			if (typeof value !== 'object') {
				if (!isSameScalar(value, converted, key, names)) throw invalid(field)
				continue
			}

			// protobufjs puts whatever has a length into a field for bytes, unchanged
			if (value === converted) {
				if (!isByteArray(value)) throw invalid(field)
				output[key] = Buffer.from(value)
				continue
			}

			if (!converted || typeof converted !== 'object' || Array.isArray(value) !== Array.isArray(converted)) {
				throw invalid(field)
			}

			const child = converted as Fields
			// A signed Long is fine for an unsigned field unless it is negative.
			if (typeof child.unsigned === 'boolean') {
				const long = value as Fields
				for (const name of Object.keys(long)) {
					if (typeof long[name] !== typeof child[name]) throw invalid(`${field}.${name}`)
				}

				const { low, high, unsigned = false } = long
				if (low !== child.low || high !== child.high || (unsigned !== child.unsigned && Number(high) < 0)) {
					throw invalid(field)
				}

				continue
			}

			const type = mediaType(child)
			const wrapped = viewOnce || viewOnceWrappers.has(key)
			const childNames = Array.isArray(child) ? () => names()[key] as Fields : enumNames(child)
			if ('upload' in value) {
				const { upload, ...rest } = value
				if (!type) throw invalid(`${field}.upload`)
				const outer = uploads.length
				visit(rest, child, field, wrapped, childNames)
				const once = wrapped || child.viewOnce === true
				if (once) thumbnails.delete(child)
				if (upload === undefined) {
					addThumbnail(child)
					continue
				}

				if (!isUpload(upload)) throw invalid(`${field}.upload`)
				// a document takes its preview along, as the larger version is encrypted with the key of the document
				const image = thumbnails.get(child)
				const previewImage = type === 'document' ? image : undefined
				// the sound of a sticker has to be on it before the sticker itself is prepared
				const nested = uploads.splice(outer)
				uploads.push(async () => {
					await Promise.all(nested.map(run => run()))
					if (image && !previewImage) await replaceThumbnail(child, image, prepareThumbnail)
					output[key] = await uploadMedia(child, type, key === 'ptvMessage', once, upload, previewImage, prepare)
				})
			} else {
				visit(value as Fields, child, field, wrapped, childNames)
				if (type && (wrapped || child.viewOnce === true)) thumbnails.delete(child)
				addThumbnail(child)
			}
		}

		if (target instanceof proto.Message.InteractiveMessage.Header) checkHeader(target, path)
	}

	visit(source, message, '', false, enumNames(message))
	return { message, uploads }
}
