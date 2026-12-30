import { Boom } from '@hapi/boom'
import { createHash, randomBytes, randomFillSync, randomInt } from 'crypto'
import type Long from 'long'
import { proto } from 'protococktail'
const baileysVersion = [2, 3000, 1060740457]
import type {
	AssignmentEventMap,
	BaileysEventEmitter,
	BaileysEventMap,
	ConnectionState,
	CoreEventMap,
	HttpRequestOptions,
	WACallUpdateType,
	WAMessageKey,
	WAVersion
} from '../Types'
import { DisconnectReason } from '../Types'
import { type BinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, jidDecode } from '../WABinary'
import { sha256 } from './crypto'
import { describeError } from './describe-error'
import { httpFetch } from './http-request'
import { requestWaWebVersion, VERSION_FETCH_TIMEOUT_MS } from './wa-web-version'

/**
 * Saves binary data in JSON and reads it back. Pass `replacer` to `JSON.stringify()` and `reviver` to
 * `JSON.parse()` when you store credentials or keys as JSON.
 */
export const BufferJSON = {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	replacer: (k: any, value: any) => {
		if (Buffer.isBuffer(value) || value instanceof Uint8Array || value?.type === 'Buffer') {
			return { type: 'Buffer', data: Buffer.from(value?.data || value).toString('base64') }
		}

		return value
	},

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	reviver: (_: any, value: any) => {
		if (typeof value === 'object' && value !== null && value.type === 'Buffer' && typeof value.data === 'string') {
			return Buffer.from(value.data, 'base64')
		}

		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			const keys = Object.keys(value)
			if (
				keys.length > 0 &&
				keys.every((k, i) => {
					if (k !== String(i)) {
						return false
					}

					const v = value[k]
					return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255
				})
			) {
				return Buffer.from(keys.map(k => value[k]))
			}
		}

		return value
	}
}

/**
 * Tells who sent a message.
 *
 * @param key - the message's key
 * @param meId - what to return for your own messages
 * @returns the sender's JID, or an empty string if there is no key
 */
export const getKeyAuthor = (key: WAMessageKey | undefined | null, meId = 'me') =>
	(key?.fromMe ? meId : key?.participantAlt || key?.remoteJidAlt || key?.participant || key?.remoteJid) || ''

/**
 * Tells whether a string is missing or empty.
 *
 * @param value - the string
 * @returns whether it is `null`, `undefined` or `''`
 */
export const isStringNullOrEmpty = (value: string | null | undefined): value is null | undefined | '' =>
	// eslint-disable-next-line eqeqeq
	value == null || value === ''

/**
 * Adds 1 to 16 random bytes to a message, as WhatsApp does before encrypting it.
 *
 * @param msg - the encoded message
 * @returns the message with padding
 */
export const writeRandomPadMax16 = (msg: Uint8Array) => {
	const pad = randomBytes(1)
	const padLength = (pad[0]! & 0x0f) + 1

	return Buffer.concat([msg, Buffer.alloc(padLength, padLength)])
}

/**
 * Removes the padding of a decrypted message.
 *
 * @param e - the message with padding
 * @returns the message without it
 * @throws `Error` if the message is empty or the padding is longer than the message
 */
export const unpadRandomMax16 = (e: Uint8Array | Buffer) => {
	const t = new Uint8Array(e)
	if (0 === t.length) {
		throw new Error('unpadPkcs7 given empty bytes')
	}

	var r = t[t.length - 1]!
	if (r > t.length) {
		throw new Error(`unpad given ${t.length} bytes, but pad is ${r}`)
	}

	return new Uint8Array(t.buffer, t.byteOffset, t.length - r)
}

// code is inspired by whatsmeow
/**
 * Makes the hash of a group's devices, which WhatsApp uses to notice that a sender's list is out of date.
 *
 * @param participants - the devices' JIDs
 * @returns the hash, starting with `2:`
 */
export const generateParticipantHashV2 = (participants: string[]): string => {
	participants.sort()
	const sha256Hash = sha256(Buffer.from(participants.join(''))).toString('base64')
	return '2:' + sha256Hash.slice(0, 6)
}

/**
 * Encodes a message and adds padding, ready to encrypt.
 *
 * @param message - the message
 * @returns the bytes
 */
export const encodeWAMessage = (message: proto.IMessage) => writeRandomPadMax16(proto.Message.encode(message).finish())

/**
 * Makes a random Signal registration ID.
 *
 * @returns the ID
 */
export const generateRegistrationId = (): number => {
	// WA Web picks from 1..16380 and never uses 0 (WASignalOther)
	return randomInt(1, 16381)
}

/**
 * Writes a number as bytes, highest first.
 *
 * @param e - the number
 * @param t - how many bytes to use
 * @returns the bytes
 */
export const encodeBigEndian = (e: number, t = 4) => {
	let r = e
	const a = new Uint8Array(t)
	for (let i = t - 1; i >= 0; i--) {
		a[i] = 255 & r
		r >>>= 8
	}

	return a
}

/**
 * Turns a number from a protobuf, which may be a `Long`, into a plain number.
 *
 * @param t - the number
 * @returns the plain number, or `0` if it is missing
 */
export const toNumber = (t: Long | number | null | undefined): number => {
	if (typeof t === 'object' && t) {
		if ('toNumber' in t && typeof t.toNumber === 'function') {
			return t.toNumber()
		}

		const { low, high, unsigned } = t as { low?: number; high?: number; unsigned?: boolean }
		if (typeof low === 'number') {
			if (typeof high === 'number') {
				return (unsigned ? high >>> 0 : high) * 0x100000000 + (low >>> 0)
			}

			return unsigned ? low >>> 0 : low
		}

		return 0
	}

	return t || 0
}

/**
 * Gives a date in Unix seconds.
 *
 * @param date - the date; now by default
 * @returns the seconds since 1970
 */
export const unixTimestampSeconds = (date: Date = new Date()) => Math.floor(date.getTime() / 1000)

/** A timer made by {@link debouncedTimeout}. */
export type DebouncedTimeout = ReturnType<typeof debouncedTimeout>

/**
 * Makes a timer that starts over each time you call `start()`.
 *
 * @param intervalMs - how long to wait, in milliseconds
 * @param task - what to run
 * @returns the timer
 */
export const debouncedTimeout = (intervalMs = 1000, task?: () => void) => {
	let timeout: NodeJS.Timeout | undefined
	return {
		/** Starts the timer, or starts it over. Can change the wait and the task. */
		start: (newIntervalMs?: number, newTask?: () => void) => {
			task = newTask || task
			intervalMs = newIntervalMs || intervalMs
			timeout && clearTimeout(timeout)
			timeout = setTimeout(() => task?.(), intervalMs)
		},
		/** Stops the timer. */
		cancel: () => {
			timeout && clearTimeout(timeout)
			timeout = undefined
		},
		/** Changes what to run. */
		setTask: (newTask: () => void) => (task = newTask),
		/** Changes how long to wait the next time it starts. */
		setInterval: (newInterval: number) => (intervalMs = newInterval)
	}
}

/**
 * Waits.
 *
 * @param ms - how long, in milliseconds
 */
export const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Waits, and can be stopped early.
 *
 * @param ms - how long, in milliseconds
 * @returns the promise in `delay`, and `cancel()`, which rejects it
 */
export const delayCancellable = (ms: number) => {
	const origin = new Error()
	let timeout: NodeJS.Timeout
	let settled = false
	let reject: (error: unknown) => void
	const delay: Promise<void> = new Promise((resolve, _reject) => {
		timeout = setTimeout(() => {
			settled = true
			resolve()
		}, ms)
		reject = _reject
	})
	const cancel = () => {
		if (settled) {
			return
		}

		settled = true
		clearTimeout(timeout)
		reject(
			new Boom('Cancelled', {
				statusCode: 500,
				data: {
					stack: origin.stack
				}
			})
		)
	}

	return { delay, cancel }
}

/**
 * Makes a promise that is rejected if it takes too long.
 *
 * @param ms - how long it may take, in milliseconds; no limit when missing
 * @param promise - the work, like the function you pass to `new Promise()`
 * @returns the result
 * @throws `Boom` 408 when it takes too long
 */
export function promiseTimeout<T>(
	ms: number | undefined,
	promise: (resolve: (v: T) => void, reject: (error: any) => void) => void
): Promise<T> {
	if (!ms) {
		return new Promise(promise)
	}

	const origin = new Error()
	return new Promise<T>((resolve, reject) => {
		let settled = false

		const onResolve = (value: T) => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(timer)
			resolve(value)
		}

		const onReject = (err: unknown) => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(timer)
			reject(err)
		}

		// before the executor runs, so that the time it takes counts too
		const timer = setTimeout(() => {
			onReject(
				new Boom('Timed Out', {
					statusCode: DisconnectReason.timedOut,
					data: {
						stack: origin.stack
					}
				})
			)
		}, ms)

		try {
			promise(onResolve, onReject)
		} catch (err) {
			onReject(err)
		}
	})
}

// inspired from whatsmeow code
// https://github.com/tulir/whatsmeow/blob/64bc969fbe78d31ae0dd443b8d4c80a5d026d07a/send.go#L42
/**
 * Makes an ID for a message, the way WhatsApp Web does.
 *
 * @param userId - your own JID, which makes the ID more unique
 * @returns the ID, starting with `3EB0`
 */
export const generateMessageIDV2 = (userId?: string): string => {
	const data = Buffer.alloc(8 + 20 + 16)
	// seconds as a 64 bit number, whose upper half stays 0 until the year 2106
	const seconds = Math.floor(Date.now() / 1000)
	data.writeUInt32BE(Math.floor(seconds / 0x100000000), 0)
	data.writeUInt32BE(seconds >>> 0, 4)

	if (userId) {
		const id = jidDecode(userId)
		if (id?.user) {
			data.write(id.user, 8)
			data.write('@c.us', 8 + id.user.length)
		}
	}

	randomFillSync(data, 28, 16)

	const hash = createHash('sha256').update(data).digest('hex')
	return '3EB0' + hash.substring(0, 18).toUpperCase()
}

// generate a random ID to attach to a message
/**
 * Makes a random ID for a message. Prefer {@link generateMessageIDV2}.
 *
 * @returns the ID, starting with `3EB0`
 */
export const generateMessageID = () => '3EB0' + randomBytes(18).toString('hex').toUpperCase()

type WaitForUpdate<U> = (check: (update: U) => Promise<boolean | undefined>, timeoutMs?: number) => Promise<void>

/**
 * Makes a function that waits until an event passes a check.
 *
 * @param ev - the event emitter, such as `sock.ev`
 * @param event - the event's name
 * @returns the function. Give it the check and, if you like, a time limit in milliseconds. It rejects when the
 * connection closes
 */
export function bindWaitForEvent<T extends keyof CoreEventMap>(
	ev: Pick<BaileysEventEmitter<CoreEventMap>, 'on' | 'off'>,
	event: T
): WaitForUpdate<CoreEventMap[T]>
export function bindWaitForEvent<T extends keyof (CoreEventMap & AssignmentEventMap)>(
	ev: Pick<BaileysEventEmitter<CoreEventMap & AssignmentEventMap>, 'on' | 'off'>,
	event: T
): WaitForUpdate<(CoreEventMap & AssignmentEventMap)[T]>
export function bindWaitForEvent<T extends keyof BaileysEventMap>(
	ev: BaileysEventEmitter,
	event: T
): WaitForUpdate<BaileysEventMap[T]>
export function bindWaitForEvent<EventMap extends Pick<BaileysEventMap, 'connection.update'>, T extends keyof EventMap>(
	ev: Pick<BaileysEventEmitter<EventMap>, 'on' | 'off'>,
	event: T
) {
	return async (check: (u: EventMap[T]) => Promise<boolean | undefined>, timeoutMs?: number) => {
		let listener: (item: EventMap[T]) => void
		let closeListener: (state: Partial<ConnectionState>) => void
		await promiseTimeout<void>(timeoutMs, (resolve, reject) => {
			closeListener = ({ connection, lastDisconnect }) => {
				if (connection === 'close') {
					reject(
						lastDisconnect?.error || new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
					)
				}
			}

			ev.on('connection.update', closeListener)
			listener = async update => {
				try {
					if (await check(update)) {
						resolve()
					}
				} catch (err) {
					reject(err)
				}
			}

			ev.on(event, listener)
		}).finally(() => {
			ev.off(event, listener)
			ev.off('connection.update', closeListener)
		})
	}
}

/**
 * Makes a function that waits until `connection.update` passes a check.
 *
 * @param ev - the event emitter, such as `sock.ev`
 * @returns the function. Give it the check and, if you like, a time limit in milliseconds
 */
export const bindWaitForConnectionUpdate = (ev: Pick<BaileysEventEmitter<CoreEventMap>, 'on' | 'off'>) =>
	bindWaitForEvent(ev, 'connection.update')

/**
 * Reads the WhatsApp Web version from the newest Baileys code on GitHub. You rarely need it: each release already
 * has a version that works.
 *
 * @param options - options for the request
 * @returns the version. If the request fails, the one of this release with `isLatest: false` and the `error`
 */
export const fetchLatestBaileysVersion = async (options: HttpRequestOptions = {}) => {
	const URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts'
	try {
		const response = await httpFetch(URL, {
			agent: options.agent,
			dispatcher: options.dispatcher,
			method: 'GET',
			headers: options.headers,
			signal: options.signal ?? AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS)
		})
		if (!response.ok) {
			throw new Boom(`Failed to fetch latest Baileys version: ${response.statusText}`, { statusCode: response.status })
		}

		const text = await response.text()
		// Extract version from line 7 (const version = [...])
		const lines = text.split('\n')
		const versionLine = lines[6] // Line 7 (0-indexed)
		const versionMatch = versionLine!.match(/const version = \[(\d+),\s*(\d+),\s*(\d+)\]/)

		if (versionMatch) {
			const version = [parseInt(versionMatch[1]!), parseInt(versionMatch[2]!), parseInt(versionMatch[3]!)] as WAVersion

			return {
				version,
				isLatest: true
			}
		} else {
			throw new Error('Could not parse version from Defaults/index.ts')
		}
	} catch (error) {
		return {
			version: baileysVersion as WAVersion,
			isLatest: false,
			error
		}
	}
}

/**
 * Reads the newest version from WhatsApp Web itself. It may be too new for this release of Baileys.
 *
 * @param options - options for the request
 * @returns the version. If the request fails, the one of this release with `isLatest: false` and the `error`
 */
export const fetchLatestWaWebVersion = async (options: HttpRequestOptions = {}) => {
	try {
		const { response, version } = await requestWaWebVersion(options)

		if (!response.ok) {
			throw new Boom(`Failed to fetch sw.js: ${response.statusText}`, { statusCode: response.status })
		}

		if (!version) {
			return {
				version: baileysVersion as WAVersion,
				isLatest: false,
				error: {
					message: 'Could not find client revision in the fetched content'
				}
			}
		}

		return {
			version: version as WAVersion,
			isLatest: true
		}
	} catch (error) {
		return {
			version: baileysVersion as WAVersion,
			isLatest: false,
			error
		}
	}
}

/**
 * Makes the start of the stanza IDs of one connection.
 *
 * @returns the prefix
 */
export const generateMdTagPrefix = () => {
	const bytes = randomBytes(4)
	return `${bytes.readUInt16BE()}.${bytes.readUInt16BE(2)}-`
}

const STATUS_MAP: { [_: string]: proto.WebMessageInfo.Status } = {
	sender: proto.WebMessageInfo.Status.SERVER_ACK,
	delivery: proto.WebMessageInfo.Status.DELIVERY_ACK,
	played: proto.WebMessageInfo.Status.PLAYED,
	'played-self': proto.WebMessageInfo.Status.PLAYED,
	read: proto.WebMessageInfo.Status.READ,
	'read-self': proto.WebMessageInfo.Status.READ
}
/**
 * Turns the type of a receipt into the status it gives a message.
 *
 * @param type - the receipt's type; `undefined` for a delivery receipt
 * @returns the status, or `undefined` for a type that doesn't change it
 */
export const getStatusFromReceiptType = (type: string | undefined) => {
	const status = STATUS_MAP[type!]
	if (typeof type === 'undefined') {
		return proto.WebMessageInfo.Status.DELIVERY_ACK
	}

	return status
}

/** stream error code after which WhatsApp Web logs out (`WAWebHandleStreamError`) */
const STREAM_ERROR_LOGOUT_CODE = 516

/**
 * Maps a `<stream:error>` node to a Baileys `DisconnectReason`, following WhatsApp Web
 * (`WAWebHandleStreamError`). The checks run in this order:
 * 1. a `<conflict>` child, wherever it is among the children and whatever the `code` attribute says: `type="replaced"` is 440
 *    (`connectionReplaced`), another client took over. Any other type is 401 (`loggedOut`), since WA Web
 *    treats every other type as `device_removed`, clears its credentials and logs out.
 * 2. the `code` attribute: 516 is 401 (`loggedOut`), as WA Web logs out on it. Any other code is passed
 *    through (for example 500, 503, 515).
 * 3. no `code` and any other child (`<ack>`, `<xml-not-well-formed>`, unknown or none): 408 (`connectionLost`).
 *    WA Web only closes the socket and reconnects; the credentials are fine.
 *
 * @param node - the `<stream:error>` node
 * @returns the `reason` and the `statusCode`
 */
export const getErrorCodeFromStreamError = (node: BinaryNode) => {
	const conflictNode = getBinaryNodeChild(node, 'conflict')
	const [firstChild] = getAllBinaryNodeChildren(node)
	const reasonNode = conflictNode || firstChild
	let reason = reasonNode?.tag || 'unknown'

	let statusCode: number
	if (conflictNode) {
		statusCode =
			conflictNode.attrs.type === 'replaced' ? DisconnectReason.connectionReplaced : DisconnectReason.loggedOut
	} else if (node.attrs.code) {
		statusCode = +node.attrs.code
		if (statusCode === STREAM_ERROR_LOGOUT_CODE) {
			statusCode = DisconnectReason.loggedOut
		}
	} else {
		statusCode = DisconnectReason.connectionLost
	}

	if (statusCode === DisconnectReason.restartRequired) {
		reason = 'restart required'
	}

	return {
		reason,
		statusCode
	}
}

/**
 * Turns the node inside a `<call>` stanza into what happened to the call.
 *
 * @param node - the node
 * @returns what happened
 */
export const getCallStatusFromNode = ({ tag, attrs }: BinaryNode) => {
	let status: WACallUpdateType
	switch (tag) {
		case 'offer':
		case 'offer_notice':
			status = 'offer'
			break
		case 'terminate':
			if (attrs.reason === 'timeout') {
				status = 'timeout'
			} else {
				//fired when accepted/rejected/timeout/caller hangs up
				status = 'terminate'
			}

			break
		case 'preaccept':
			status = 'preaccept'
			break
		case 'transport':
			status = 'transport'
			break
		case 'relaylatency':
			status = 'relaylatency'
			break
		case 'reject':
			status = 'reject'
			break
		case 'accept':
			status = 'accept'
			break
		default:
			status = 'ringing'
			break
	}

	return status
}

const UNEXPECTED_SERVER_CODE_TEXT = 'Unexpected server response: '

/**
 * Turns an error of the WebSocket into a status code.
 *
 * @param error - the error
 * @returns the HTTP code in the error, 408 for network problems, or 500 for anything else
 */
export const getCodeFromWSError = (error: Error) => {
	let statusCode = 500
	if (error?.message?.includes(UNEXPECTED_SERVER_CODE_TEXT)) {
		const code = +error?.message.slice(UNEXPECTED_SERVER_CODE_TEXT.length)
		if (!Number.isNaN(code) && code >= 400) {
			statusCode = code
		}
	} else if (
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(error as any)?.code?.startsWith('E') ||
		error?.message?.includes('timed out')
	) {
		// handle ETIMEOUT, ENOTFOUND etc
		statusCode = 408
	}

	return statusCode
}

/**
 * Tells whether the phone runs WhatsApp Business.
 *
 * @param platform - `platform` of the credentials
 * @returns whether it is WhatsApp Business on iPhone or Android
 */
export const isWABusinessPlatform = (platform: string) => {
	return platform === 'smbi' || platform === 'smba'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
/**
 * Removes the keys of an object that are `undefined`. Changes the object itself.
 *
 * @param obj - the object
 * @returns the same object
 */
export function trimUndefined(obj: { [_: string]: any }) {
	for (const key in obj) {
		if (typeof obj[key] === 'undefined') {
			delete obj[key]
		}
	}

	return obj
}

const CROCKFORD_CHARACTERS = '123456789ABCDEFGHJKLMNPQRSTVWXYZ'

/**
 * Writes bytes with the letters and digits of a pairing code.
 *
 * @param buffer - the bytes
 * @returns the text
 */
export function bytesToCrockford(buffer: Buffer): string {
	let value = 0
	let bitCount = 0
	const crockford: string[] = []

	for (const element of buffer) {
		value = (value << 8) | (element & 0xff)
		bitCount += 8

		while (bitCount >= 5) {
			crockford.push(CROCKFORD_CHARACTERS.charAt((value >>> (bitCount - 5)) & 31))
			bitCount -= 5
		}
	}

	if (bitCount > 0) {
		crockford.push(CROCKFORD_CHARACTERS.charAt((value << (5 - bitCount)) & 31))
	}

	return crockford.join('')
}

/**
 * Encodes a channel post. Channels aren't encrypted, so it gets no padding.
 *
 * @param message - the post
 * @returns the bytes
 */
export function encodeNewsletterMessage(message: proto.IMessage): Uint8Array {
	return proto.Message.encode(message).finish()
}

/**
 * Schedule an async function on the microtask queue.
 *
 * Catches synchronous throws and promise rejections from the function.
 * When the logger supplies an `error` method, reports failures there with
 * the supplied context.
 *
 * @param work the async work to run detached
 * @param logger child logger to use for error reporting
 * @param context structured context attached to the log entry (operation
 *                name, ids, etc.) so operators can correlate the failure
 *                with the call site
 */
export function runDetached(
	work: () => Promise<unknown>,
	logger: { warn?: (obj: unknown, msg?: string) => void; error?: (obj: unknown, msg?: string) => void },
	context: Record<string, unknown> = {}
): void {
	// Schedule `work()` on a microtask rather than calling it inline. An
	// `async` function still runs its synchronous prologue (variable
	// initialization, the first chunk before any await) in the caller's
	// tick when invoked directly, which defeats the "detached" name: a
	// caller firing many runDetached calls in a hot loop would still feel
	// the prologue cost on its own clock. Scheduling via
	// `Promise.resolve().then(work)` defers the entire body — sync
	// prologue included — to the microtask queue, and additionally folds
	// synchronous throws from `work` into the same rejection-handling
	// path as async rejections (the `.catch` below handles both
	// uniformly, so the previous try/catch around the synchronous call
	// is no longer needed).
	//
	// `err` goes LAST in the log spread so a caller-supplied `context.err`
	// can't shadow the actual exception in the structured log.
	Promise.resolve()
		.then(work)
		.catch((err: unknown) => {
			logger.error?.({ ...context, err: describeError(err) }, 'runDetached: detached work rejected')
		})
}
