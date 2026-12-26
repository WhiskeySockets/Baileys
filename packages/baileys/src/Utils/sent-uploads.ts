import type { WAMediaUploadFunction } from '../Types'
import { unixTimestampSeconds } from './generics'

/** An upload that later messages with the same file can point to. */
export type SentUpload<Details = unknown> = {
	/** the fields of the message that belong to the uploaded file */
	file: { mediaKeyTimestamp: number } & Record<string, unknown>
	/** what was read from the file for the first message, such as its thumbnail */
	details: Details
}

/** WA Web uses an upload again for two to three days (WAIsMediaKeyReusable) */
const MAX_AGE_SECONDS = 2 * 24 * 60 * 60
/** an entry is about 1 KB, most of it the thumbnail */
const MAX_UPLOADS = 32

type Entry = {
	/** what a running upload gives, or undefined if it fails */
	result: Promise<SentUpload | undefined>
	/** set once it is uploaded */
	sent?: SentUpload
}

const isUsable = ({ sent }: Entry) => {
	const age = sent ? unixTimestampSeconds() - sent.file.mediaKeyTimestamp : 0
	return age >= 0 && age <= MAX_AGE_SECONDS
}

const makeSentUploads = () => {
	/** the one used last is at the end */
	const uploads = new Map<string, Entry>()

	return {
		/** The upload of this file, also while it still runs. A failed one resolves to undefined. */
		find: <Details>(key: string) => {
			const entry = uploads.get(key)
			uploads.delete(key)
			if (!entry || !isUsable(entry)) {
				return undefined
			}

			uploads.set(key, entry)
			return entry.result as Promise<SentUpload<Details> | undefined>
		},
		/**
		 * Announces an upload, so that messages sent meanwhile wait for it. Must be finished, without a value if it failed.
		 * Gives undefined if another message has announced it first, after a failed upload that both waited for.
		 */
		start: (key: string) => {
			if (uploads.has(key)) {
				return undefined
			}

			let resolve!: (sent?: SentUpload) => void
			const entry: Entry = { result: new Promise(r => (resolve = r)) }
			uploads.set(key, entry)
			if (uploads.size > MAX_UPLOADS) {
				uploads.delete(uploads.keys().next().value!)
			}

			return (sent?: SentUpload) => {
				entry.sent = sent
				if (!sent && uploads.get(key) === entry) {
					uploads.delete(key)
				}

				resolve(sent)
			}
		},
		/** Drops the upload with this path, as its file is no longer on the server */
		forget: (directPath: string) => {
			for (const [key, { sent }] of uploads) {
				if (sent?.file.directPath === directPath) {
					uploads.delete(key)
				}
			}
		}
	}
}

const uploadsOf = new WeakMap<WAMediaUploadFunction, ReturnType<typeof makeSentUploads>>()

/** Remembers what this function uploads. For a socket's own one only: another may do more than upload. */
export const rememberUploads = (upload: WAMediaUploadFunction) => {
	uploadsOf.set(upload, makeSentUploads())
	return upload
}

export const getSentUploads = (upload: WAMediaUploadFunction) => uploadsOf.get(upload)
