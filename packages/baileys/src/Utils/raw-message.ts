import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import { Readable } from 'stream'
import type { AnyMediaMessageContent, RawMessage, WAMediaUpload } from '../Types'
import { BufferJSON } from './generics'

type Fields = Record<string, unknown>
type PrepareMedia = (media: AnyMediaMessageContent) => Promise<proto.IMessage>

const invalid = (path: string) => new Boom(`Unknown or invalid raw message field: ${path}`, { statusCode: 400 })

// fromObject returns existing protobuf instances (including nested ones) by reference.
const copy = (value: unknown, upload = false): unknown => {
	if (!value || typeof value !== 'object') return value
	if (value instanceof Uint8Array) return upload ? value : Buffer.from(value)
	if (Array.isArray(value)) return value.map(item => copy(item))
	if ('type' in value && value.type === 'Buffer' && 'data' in value && Object.keys(value).length === 2) {
		if (!Array.isArray(value.data)) return BufferJSON.reviver('', value)
		// Buffer.from turns anything that isn't a byte into one
		if (!value.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) throw new Error('invalid bytes')
		return Buffer.from(value.data)
	}

	if (upload) return value
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item, key === 'upload')]))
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
const fileFields = new Set([
	'url',
	'directPath',
	'mediaKey',
	'mediaKeyTimestamp',
	'fileSha256',
	'fileEncSha256',
	'fileLength',
	'thumbnailDirectPath',
	'thumbnailSha256',
	'thumbnailEncSha256',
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
	prepare: PrepareMedia
) => {
	const fields = Object.fromEntries(Object.entries(child).filter(([name]) => !fileFields.has(name)))
	// A sticker's sound and other message-specific fields must stay out of the URL cache.
	const options = Object.fromEntries(Object.entries(fields).filter(([name]) => preparationFields.has(name)))
	// The image size is read while making the thumbnail. Keep the caller's thumbnail afterwards.
	if (type === 'image' && (!fields.width || !fields.height)) delete options.jpegThumbnail
	// View-once media never shares an upload with other messages.
	if (viewOnce) options.viewOnce = true
	const prepared = await prepare({ ...options, [type]: upload, ptv } as AnyMediaMessageContent)
	const payload = ptv ? prepared.ptvMessage : prepared[`${type}Message` as const]
	if (!payload) throw new Boom('No media returned for raw upload', { statusCode: 502 })
	// A channel upload handle belongs to the prepared object.
	return Object.assign(payload, fields)
}

type EnumNames = () => Fields

const enumNames = (message: object): EnumNames => {
	const { toObject } = message.constructor as unknown as { toObject: (message: object, options: object) => Fields }
	return () => toObject(message, { enums: String })
}

/** protobufjs turns the text 'false' into true and other text into 0 instead of refusing it. */
const isSameScalar = (value: unknown, converted: unknown, key: string, names: EnumNames) => {
	if (converted instanceof Uint8Array) return true
	if (typeof converted === 'string' || typeof converted === 'boolean') return value === converted
	if (typeof value === 'number') return String(Math.trunc(value)) === String(converted) || value === converted
	if (typeof value !== 'string' || !value.trim()) return false
	return value === String(converted) || Number(value) === converted || names()[key] === value
}

/** Converts JSON, checks every field and collects uploads without opening any files or streams. */
export const parseRawMessage = (raw: RawMessage, prepare: PrepareMedia) => {
	let source: Fields
	let message: proto.Message
	try {
		source = copy(raw) as Fields
		message = proto.Message.fromObject(source)
	} catch (err) {
		throw new Boom('Invalid raw message', { statusCode: 400, data: err })
	}

	const uploads: (() => Promise<void>)[] = []
	// protobufjs silently drops unknown fields. Compare against the converted tree, including repeated messages.
	const visit = (input: Fields, target: object, path: string, viewOnce: boolean, names: EnumNames) => {
		const output = target as Fields
		for (const [key, value] of Object.entries(input)) {
			const field = Array.isArray(input) ? `${path}[${key}]` : path ? `${path}.${key}` : key
			const converted = output[key]
			if (value === null || value === undefined) {
				if (!Object.prototype.propertyIsEnumerable.call(Object.getPrototypeOf(output), key)) throw invalid(field)
				continue
			}

			if (!Object.prototype.hasOwnProperty.call(output, key)) throw invalid(field)
			if (value instanceof Uint8Array && !(converted instanceof Uint8Array)) throw invalid(field)
			if (value instanceof Uint8Array) continue
			if (typeof value !== 'object') {
				if (!isSameScalar(value, converted, key, names)) throw invalid(field)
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

			const once = viewOnce || viewOnceWrappers.has(key)
			const childNames = Array.isArray(child) ? () => names()[key] as Fields : enumNames(child)
			if ('upload' in value) {
				const type = mediaType(child)
				const { upload, ...rest } = value
				if (!type) throw invalid(`${field}.upload`)
				const outer = uploads.length
				visit(rest, child, field, once, childNames)
				if (upload === undefined) continue
				if (!isUpload(upload)) throw invalid(`${field}.upload`)
				// the sound of a sticker has to be on it before the sticker itself is prepared
				const nested = uploads.splice(outer)
				uploads.push(async () => {
					await Promise.all(nested.map(run => run()))
					output[key] = await uploadMedia(child, type, key === 'ptvMessage', once, upload, prepare)
				})
			} else {
				visit(value as Fields, child, field, once, childNames)
			}
		}
	}

	visit(source, message, '', false, enumNames(message))
	return { message, uploads }
}
