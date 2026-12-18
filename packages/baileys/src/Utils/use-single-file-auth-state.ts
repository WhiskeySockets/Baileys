import { mkdir, open, readFile, rename } from 'fs/promises'
import { dirname, resolve } from 'path'
import { proto } from 'protococktail'
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'
import type { ILogger } from './logger'
import { makeMutex, type Mutex } from './make-mutex'

export type SingleFileAuthStateOptions = {
	/** how long writes are coalesced before flushing to disk; defaults to 3000ms */
	flushDelayMs?: number
	logger?: ILogger
}

const DEFAULT_FLUSH_DELAY_MS = 3000

/**
 * Record types whose name is a prefix of another type's name. Records are
 * stored flat as `${type}:${id}`; the colon keeps an ID that resembles
 * another type's name (for example a `sender-key` ID of `-memoryx`) from
 * colliding with that type's records. Files written before the separator
 * existed used `${type}${id}` and are migrated on open, attributing each
 * legacy key to the longest type name that prefixes it, which is how the
 * old enumeration already read them.
 */
const SIGNAL_DATA_TYPES: readonly (keyof SignalDataTypeMap)[] = [
	'sender-key-memory',
	'app-state-sync-version',
	'app-state-sync-key',
	'message-secret',
	'identity-key',
	'device-list',
	'lid-mapping',
	'sender-key',
	'tctoken',
	'pre-key',
	'session'
]

type WeakRefLike<T extends object> = { deref: () => T | undefined }

type SharedFile = {
	mutex: Mutex
	/** the live instance for this file, held weakly so dropping it releases its state */
	owner?: WeakRefLike<object>
	/**
	 * The current owner's flush, retained only while it has unflushed
	 * changes, so a reopen can land them (or surface their failure) even if
	 * the owner was dropped. Cleared once the file is clean.
	 */
	flush?: { owner: object; run: () => Promise<void> }
}

// One mutex per file path so two calls for the same file in one process do
// not write over each other. Each call still reads its own snapshot, so use
// a single live instance per file; reopen only after the previous owner is
// done with it. Entries are released once their owner is dropped and clean,
// so opening many distinct auth files does not retain their state.
const sharedFiles = new Map<string, SharedFile>()

// WeakRef and FinalizationRegistry are newer than the ES2020 lib this
// package compiles against; both are present in every supported Node.
const WeakRefImpl = (globalThis as { WeakRef?: new <T extends object>(target: T) => WeakRefLike<T> }).WeakRef

type FinalizationRegistryLike = { register: (target: object, heldValue: string) => void }

const FinalizationRegistryImpl = (
	globalThis as {
		FinalizationRegistry?: new (callback: (heldValue: string) => void) => FinalizationRegistryLike
	}
).FinalizationRegistry

const sharedFileFinalizer = FinalizationRegistryImpl
	? new FinalizationRegistryImpl(filePath => {
			const shared = sharedFiles.get(filePath)
			if (shared && !shared.flush && !shared.owner?.deref()) {
				sharedFiles.delete(filePath)
			}
		})
	: undefined

const errorCode = (error: unknown): string | undefined => {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = error.code
		return typeof code === 'string' ? code : undefined
	}

	return undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Stores the full authentication state in a single JSON file.
 *
 * Writes are coalesced: `keys.set` only marks the state dirty and schedules
 * a flush after a short debounce, while `saveCreds` and the returned `flush`
 * write immediately. Every flush writes a sibling `.temp` file, fsyncs it and
 * renames it over the target, so a crash mid-write never truncates the last
 * good state. A file that exists but does not parse as a JSON object is moved
 * aside to `<file>.corrupt` and the state starts fresh, the same recovery a
 * deleted auth folder would give, without destroying the evidence.
 *
 * The per-file mutex is per-process only. Do not share one auth file across
 * multiple Baileys processes; use `useSqliteAuthState` for that.
 */
export const useSingleFileAuthState = async (
	fileName: string,
	options: SingleFileAuthStateOptions = {}
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; flush: () => Promise<void> }> => {
	const filePath = resolve(fileName)
	const flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS
	const logger = options.logger

	let shared = sharedFiles.get(filePath)
	if (!shared) {
		shared = { mutex: makeMutex() }
		sharedFiles.set(filePath, shared)
	}

	const { mutex } = shared
	// Identity of this instance for ownership; the returned object's
	// closures capture it, so it stays alive exactly as long as they do.
	const ownerToken = {}
	const previousFlush = shared.flush?.run
	shared.owner = WeakRefImpl ? new WeakRefImpl(ownerToken) : undefined
	sharedFileFinalizer?.register(ownerToken, filePath)
	// Let a previous owner of this file land its pending writes before
	// reading, so the snapshot below is not stale by one debounce window.
	// A failed flush rejects the reopen instead of handing back a snapshot
	// that is missing the previous owner's keys; the previous owner stays
	// registered, so a later reopen retries its flush.
	await previousFlush?.()

	const store: Record<string, unknown> = {}
	await mkdir(dirname(filePath), { recursive: true })
	await mutex.mutex(async () => {
		let raw: string
		try {
			raw = await readFile(filePath, { encoding: 'utf-8' })
		} catch (error) {
			if (errorCode(error) === 'ENOENT') return
			if (errorCode(error) === 'EISDIR') {
				throw new Error(
					`found something that is not a file at ${filePath}, either delete it or specify a different location`
				)
			}

			throw error
		}

		let parsed: unknown
		try {
			parsed = JSON.parse(raw, BufferJSON.reviver)
		} catch {
			parsed = undefined
		}

		if (isRecord(parsed)) {
			Object.assign(store, parsed)
		} else {
			// Unparseable or not a JSON object: keep it for inspection under
			// `.corrupt` and start from an empty state.
			await rename(filePath, `${filePath}.corrupt`)
			logger?.warn({ filePath }, 'auth file was corrupt, moved aside and starting fresh')
		}
	})

	// Migrate legacy `${type}${id}` keys to `${type}:${id}` in memory; the
	// next flush persists the new form. A key already in the new form wins
	// over a legacy key for the same record, and unknown keys are left
	// untouched for forward compatibility.
	for (const key of Object.keys(store)) {
		if (key === 'creds' || SIGNAL_DATA_TYPES.some(type => key.startsWith(`${type}:`))) continue
		const type = SIGNAL_DATA_TYPES.find(candidate => key.startsWith(candidate))
		if (!type) continue
		const migratedKey = `${type}:${key.slice(type.length)}`
		if (!(migratedKey in store)) {
			store[migratedKey] = store[key]
		}

		delete store[key]
	}

	if (!isRecord(store.creds)) {
		store.creds = initAuthCreds()
	}

	const creds = store.creds as AuthenticationCreds

	let version = 0
	let savedVersion = 0
	let timer: ReturnType<typeof setTimeout> | undefined

	const schedule = () => {
		if (timer) return
		timer = setTimeout(() => {
			timer = undefined
			flush().catch(error => {
				logger?.error({ err: error, filePath }, 'failed to flush auth state, retry scheduled')
			})
		}, flushDelayMs)
	}

	const flush = (): Promise<void> => {
		if (timer) {
			clearTimeout(timer)
			timer = undefined
		}

		return mutex.mutex(async () => {
			if (version === savedVersion) {
				// Clean: stop retaining this instance through the shared entry.
				if (shared.flush?.run === flush) {
					shared.flush = undefined
				}

				return
			}

			const flushing = version
			const tempPath = `${filePath}.temp`
			try {
				// The file holds session keys, so it must never be readable
				// by other users: enforce 0600 on the temp file before
				// writing, including when it already exists with wider
				// permissions, since the rename carries its mode over.
				const handle = await open(tempPath, 'w', 0o600)
				try {
					await handle.chmod(0o600)
					await handle.writeFile(JSON.stringify(store, BufferJSON.replacer))
					await handle.datasync()
				} finally {
					await handle.close()
				}

				await rename(tempPath, filePath)
				savedVersion = flushing
				if (version === savedVersion && shared.flush?.run === flush) {
					shared.flush = undefined
				}
			} catch (error) {
				// Stay dirty and try again after the debounce window; the
				// caller of an explicit flush still sees the failure.
				schedule()
				throw error
			}
		})
	}

	// Retain this instance in the shared entry only while it owns the file
	// and has changes to land; a superseded instance must not replace the
	// current owner's flush.
	const retainWhileDirty = () => {
		if (shared.owner?.deref() === ownerToken) {
			shared.flush = { owner: ownerToken, run: flush }
		}
	}

	const recordKey = (type: keyof SignalDataTypeMap, id: string) => `${type}:${id}`

	const revive = <T extends keyof SignalDataTypeMap>(type: T, value: unknown): SignalDataTypeMap[T] => {
		if (type === 'app-state-sync-key') {
			// `fromObject` is the protobuf codec's tolerant JSON-input parser;
			// it accepts any plain object shape and validates internally.
			return proto.Message.AppStateSyncKeyData.fromObject(
				value as Parameters<typeof proto.Message.AppStateSyncKeyData.fromObject>[0]
			) as unknown as SignalDataTypeMap[T]
		}

		return value as SignalDataTypeMap[T]
	}

	const idsOfType = <T extends keyof SignalDataTypeMap>(type: T): string[] => {
		const prefix = `${type}:`
		const ids: string[] = []
		for (const key of Object.keys(store)) {
			if (key.startsWith(prefix)) {
				ids.push(key.slice(prefix.length))
			}
		}

		return ids
	}

	const markDirty = () => {
		version++
		retainWhileDirty()
		schedule()
	}

	return {
		state: {
			creds,
			keys: {
				get: <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
					const data: { [id: string]: SignalDataTypeMap[T] } = {}
					for (const id of ids) {
						const value = store[recordKey(type, id)]
						if (value !== undefined && value !== null) {
							data[id] = revive(type, value)
						}
					}

					return data
				},
				set: (data: SignalDataSet) => {
					for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
						const items = data[type]
						if (!items) continue
						for (const id of Object.keys(items)) {
							const value = items[id]
							if (value) {
								store[recordKey(type, id)] = value
							} else {
								delete store[recordKey(type, id)]
							}
						}
					}

					markDirty()
				},
				clear: () => {
					for (const key of Object.keys(store)) {
						if (key !== 'creds') delete store[key]
					}

					markDirty()
				},
				list: async function* <T extends keyof SignalDataTypeMap>(
					type: T
				): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
					for (const id of idsOfType(type)) {
						const value = store[recordKey(type, id)]
						if (value !== undefined && value !== null) {
							yield [id, revive(type, value)] as const
						}
					}
				},
				listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
					yield* idsOfType(type)
				}
			}
		},
		saveCreds: () => {
			// creds is the same object the caller mutates, so it is already
			// part of the store; only the dirty mark and flush are needed.
			version++
			retainWhileDirty()
			return flush()
		},
		flush
	}
}
