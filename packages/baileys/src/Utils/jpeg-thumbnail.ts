import { Boom } from '@hapi/boom'
import { promises as fs } from 'fs'
import { createRequire } from 'module'

/** What `thumbnail/src/lib.rs` exports. */
type ThumbnailModule = {
	memory: WebAssembly.Memory
	open(length: number): number
	make(width: number): number
	thumbnail(): number
	thumbnail_length(): number
	width(): number
	height(): number
}

/** `Refused` in `thumbnail/src/thumbnail.rs`. */
const TOO_LARGE = 2
const TOO_MUCH_WORK = 3
/** Wider pictures are not thumbnails. The module is made for small ones. */
const MAX_WIDTH = 320
/** WhatsApp takes no larger pictures. */
const MAX_FILE_BYTES = 32 << 20
/** A picture blocks everything else in the process, and the image of a link preview comes from a stranger's website. */
const MAX_MS = 1000
/** WebAssembly memory only grows. An instance that needed more than this for a picture is let go after it. */
const MAX_KEPT_BYTES = 8 << 20

let hasSharp: Promise<boolean> | undefined
let compiled: Promise<WebAssembly.Module | undefined> | undefined
let instance: ThumbnailModule | undefined
let deadline = 0
let previous = Promise.resolve()

/** The module asks this while it works. */
const imports = { baileys: { is_late: () => (performance.now() > deadline ? 1 : 0) } }

/** Pictures wait for each other, and messages and timers get their turn between two of them. */
const waitForTurn = () => (previous = previous.then(() => new Promise<void>(resolve => setImmediate(resolve))))

const compile = async () => {
	const file = new URL('../../thumbnail/jpeg-thumbnail.wasm', import.meta.url)
	return WebAssembly.compile(await fs.readFile(file))
}

/** Gives nothing where there is no module, for example in an app that was bundled into one file. */
const load = () =>
	(compiled ??= compile().catch(error => {
		if (error.code === 'EMFILE' || error.code === 'ENFILE') {
			// too many files are open right now, so the next picture tries again
			compiled = undefined
		}

		return undefined
	}))

/** Such a file must not go to `jimp` either: it decodes every pixel, which takes several times as long and more memory. */
const refuse = (reason: string) => new Boom(`This JPEG ${reason} for a thumbnail`)

const isInstalled = (name: string) => {
	try {
		createRequire(import.meta.url).resolve(name)
		return true
	} catch {
		return false
	}
}

const isJpeg = (start: Uint8Array) => start[0] === 0xff && start[1] === 0xd8 && start[2] === 0xff

const readJpeg = async (path: string) => {
	const stats = await fs.stat(path)
	if (!stats.isFile()) {
		return
	}

	const file = await fs.open(path)
	try {
		const { buffer } = await file.read(Buffer.alloc(3), 0, 3, 0)
		if (!isJpeg(buffer)) {
			return
		}

		return stats.size > MAX_FILE_BYTES ? 'too large' : await file.readFile()
	} finally {
		await file.close()
	}
}

/** Runs without a break, so there is never more than one picture in memory however many are sent at once. */
const make = (current: ThumbnailModule, jpeg: Uint8Array, width: number) => {
	const at = current.open(jpeg.length)
	new Uint8Array(current.memory.buffer).set(jpeg, at)
	deadline = performance.now() + MAX_MS
	const refused = current.make(width)
	const result = {
		buffer: Buffer.from(new Uint8Array(current.memory.buffer, current.thumbnail(), current.thumbnail_length())),
		original: { width: current.width(), height: current.height() }
	}
	if (current.memory.buffer.byteLength <= MAX_KEPT_BYTES) {
		instance = current
	}

	return { refused, result }
}

/**
 * Makes a small JPEG of a JPEG with the WebAssembly module in `thumbnail/`, for apps without `sharp`. The module is
 * loaded for the first picture that needs it.
 *
 * @param image - the picture, or its path
 * @param width - the new width, in pixels
 * @returns the JPEG and the size of the original as it is seen, or `undefined` if another library has to do it: `sharp`
 * is installed, this is not a JPEG, it is damaged, or the module is missing. Throws if the picture is over a limit
 */
export const makeJpegThumbnail = async (image: Uint8Array | string, width: number) => {
	if (!Number.isInteger(width) || width < 1 || width > MAX_WIDTH || (typeof image !== 'string' && !isJpeg(image))) {
		return
	}

	hasSharp ??= import('sharp').then(
		() => true,
		() => false
	)
	if ((await hasSharp) || !isInstalled('jimp')) {
		return
	}

	// a link, or a path that cannot be read, is up to the other library
	const jpeg = typeof image === 'string' ? await readJpeg(image).catch(() => undefined) : image
	const module = jpeg && (await load())
	if (!module) {
		return
	}

	if (jpeg === 'too large' || jpeg.length > MAX_FILE_BYTES) {
		throw refuse('is too large')
	}

	await waitForTurn()
	let current: ThumbnailModule
	try {
		current = instance ?? (new WebAssembly.Instance(module, imports).exports as ThumbnailModule)
	} catch {
		// the system gives no memory for it
		return
	}

	// `make` puts it back. After an error its memory may be in any state
	instance = undefined
	let made: ReturnType<typeof make>
	try {
		made = make(current, jpeg, width)
	} catch {
		throw refuse('needs too much memory')
	}

	if (made.refused === TOO_LARGE) {
		throw refuse('is too large')
	}

	if (made.refused === TOO_MUCH_WORK) {
		throw refuse('takes too much work')
	}

	return made.refused ? undefined : made.result
}
