// The upload handle belongs to the publish stanza and has no protobuf field.
// Key it by the media payload, which survives protobuf message wrapper creation.
// The upload paths are recorded so a handle is not reused after the payload's upload changes.
export type NewsletterMediaHandle = { handle: string; directPath?: string | null; url?: string | null }

export const newsletterMediaHandles = new WeakMap<object, NewsletterMediaHandle>()

const uploadPaths = (payload: object) => ({
	directPath: 'directPath' in payload ? (payload.directPath as string | null | undefined) : undefined,
	url: 'url' in payload ? (payload.url as string | null | undefined) : undefined
})

export const registerNewsletterMediaHandle = (payload: object, handle: string) => {
	newsletterMediaHandles.set(payload, { handle, ...uploadPaths(payload) })
}

/** True when `payload` still points at the upload recorded in `entry`. */
export const isSameNewsletterUpload = (entry: NewsletterMediaHandle, payload: object) => {
	const { directPath, url } = uploadPaths(payload)
	// Both paths must match, so a path added or changed after the upload also drops the handle.
	return (
		!!(entry.directPath || entry.url) &&
		(entry.directPath ?? undefined) === (directPath ?? undefined) &&
		(entry.url ?? undefined) === (url ?? undefined)
	)
}
