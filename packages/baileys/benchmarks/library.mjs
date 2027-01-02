// Loads the built library of a checkout, with the same random numbers in every run.
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const OWN_PACKAGE = fileURLToPath(new URL('..', import.meta.url))

/** How many runs of a case only warm it up before its time counts: Bun still compiles code in the 7th. */
export const WARM_UP = 8

/**
 * Where each process starts. If two that talk to each other had the same numbers, both could make the same ratchet key,
 * and a session can't hold that. All seeds are places in one cycle of 2 ** 32 numbers, and these are half of it apart.
 */
export const SEEDS = { client: 0x5eed, server: 0x5eed + 2 ** 31 }

/** mulberry32: keys, IDs and padding must be the same in every run, not secret */
const seedRandom = seed => {
	let state = seed
	const next = () => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return (t ^ (t >>> 14)) >>> 0
	}

	const fill = view => {
		const bytes = new Uint8Array(view.buffer ?? view, view.byteOffset ?? 0, view.byteLength)
		for (let i = 0; i < bytes.length; i++) bytes[i] = next()
		return view
	}

	Math.random = () => next() / 2 ** 32
	globalThis.crypto.getRandomValues = fill
	crypto.randomFillSync = fill
	crypto.randomBytes = (size, callback) => {
		const bytes = fill(Buffer.alloc(size))
		if (callback) setImmediate(callback, null, bytes)
		return bytes
	}

	syncBuiltinESMExports()
}

const noop = () => {}

export const logger = {
	level: 'silent',
	child: () => logger,
	trace: noop,
	debug: noop,
	info: noop,
	warn: noop,
	error: noop
}

/** @param packageDir - the `packages/baileys` folder of a built checkout */
export const loadLibrary = async (packageDir = OWN_PACKAGE, seed = SEEDS.client) => {
	seedRandom(seed)
	return import(pathToFileURL(join(packageDir, 'lib/index.js')).href)
}
