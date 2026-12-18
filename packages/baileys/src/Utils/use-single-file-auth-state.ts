import { mkdir, open, readFile, rename, unlink } from 'fs/promises'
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
	/**
	 * How to read a file written before the format marker existed. Such a
	 * file is normally identified by its keys, but a legacy file whose
	 * record IDs all start with a colon is byte-identical to an unmarked
	 * current-format file, so no key rule can tell them apart. Pass
	 * `'legacy'` on the first open of a file known to use the old
	 * separatorless keys, or `'current'` to force the current reading.
	 * Opening an ambiguous file without the option and changing nothing
	 * leaves it untouched, so it can still be reopened with the option;
	 * the first actual write stamps the marker with the reading in
	 * effect. A file carrying the format marker is always read by its
	 * marker.
	 */
	fileFormat?: 'legacy' | 'current'
}

const DEFAULT_FLUSH_DELAY_MS = 3000

/** debounced retries after a failed flush before the state stays dirty and waits for an explicit flush or a reopen */
const MAX_FLUSH_RETRIES = 5

/**
 * Discriminator for the on-disk key format, written on every flush. Format
 * 2 stores records flat as `${type}:${id}`; the colon keeps an ID that
 * resembles another type's name (for example a `sender-key` ID of
 * `-memoryx`) from colliding with that type's records. The legacy format
 * used `${type}${id}` with no separator and no marker, so a legacy ID
 * starting with a colon produced a key indistinguishable from a format 2
 * key for the ID without the colon. The marker is what tells the two
 * apart; see the migration on open for files written before it existed.
 */
const FORMAT_VERSION_KEY = '__formatVersion'
const FORMAT_VERSION = 2

/**
 * Record types whose name is a prefix of another type's name. Legacy keys
 * are attributed to the longest type name that prefixes them, which is how
 * the old enumeration already read them, so `sender-key-memory` must stay
 * ahead of `sender-key` here.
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
	/** initializations in flight; the registry entry must outlive them */
	pendingInitializers: number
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
			// A pending initializer is about to become the owner of this
			// entry; deleting it now would orphan that instance on a mutex
			// no later opener shares.
			if (shared && !shared.flush && !shared.pendingInitializers && !shared.owner?.deref()) {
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
 * aside to `<file>.corrupt` (or the next free `<file>.corrupt.<n>` when an
 * earlier backup exists, so a backup is never overwritten) and the state
 * starts fresh, the same recovery a deleted auth folder would give, without
 * destroying the evidence.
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
		shared = { mutex: makeMutex(), pendingInitializers: 0 }
		sharedFiles.set(filePath, shared)
	}

	shared.pendingInitializers++

	const { mutex } = shared
	// Identity of this instance for ownership; the returned object's
	// closures capture it, so it stays alive exactly as long as they do.
	const ownerToken = {}
	const previousFlush = shared.flush?.run
	sharedFileFinalizer?.register(ownerToken, filePath)
	// Let a previous owner of this file land its pending writes before
	// reading, so the snapshot below is not stale by one debounce window.
	// A failed flush rejects the reopen instead of handing back a snapshot
	// that is missing the previous owner's keys; the previous owner stays
	// registered, so a later reopen retries its flush. Ownership therefore
	// only transfers once initialization below has succeeded: taking it
	// here would leave a failed reopen as the registered owner, and the
	// previous instance could no longer register its pending writes for
	// the next reopen to land.
	try {
		await previousFlush?.()
	} catch (error) {
		shared.pendingInitializers--
		throw error
	}

	const store: Record<string, unknown> = {}
	// Only a file that parsed as an object can carry a migration worth
	// persisting; a missing or corrupt file starts fresh and stays clean
	// until the caller actually changes something.
	let loadedFromFile = false
	try {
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
				loadedFromFile = true
				Object.assign(store, parsed)
			} else {
				// Unparseable or not a JSON object: keep it for inspection and
				// start from an empty state. Reserve the first free backup name
				// exclusively, because a plain rename would silently overwrite
				// an earlier `.corrupt` backup on POSIX.
				let corruptPath = `${filePath}.corrupt`
				for (let suffix = 1; ; suffix++) {
					try {
						const reservation = await open(corruptPath, 'wx', 0o600)
						await reservation.close()
						break
					} catch (error) {
						if (errorCode(error) !== 'EEXIST') throw error
						corruptPath = `${filePath}.corrupt.${suffix}`
					}
				}

				try {
					await rename(filePath, corruptPath)
				} catch (error) {
					// Do not leave the empty reservation behind as a fake backup.
					await unlink(corruptPath).catch(() => {})
					throw error
				}

				logger?.warn({ filePath, corruptPath }, 'auth file was corrupt, moved aside and starting fresh')
			}
		})
	} catch (error) {
		shared.pendingInitializers--
		throw error
	}

	// Migrate legacy `${type}${id}` keys to `${type}:${id}` in memory; the
	// next flush persists the new form along with the format marker.
	// Unknown keys are left untouched for forward compatibility.
	//
	// The format is identified per file, never per key: in a legacy file
	// `session:foo` is the record with ID `:foo`, in a format 2 file it is
	// the record with ID `foo`, and no per-key rule can tell those apart.
	// Files written before the marker existed carry no discriminator, so
	// they are identified by evidence only a legacy writer produces: a
	// type-prefixed key without the colon separator, which format 2 never
	// writes. One such key marks the whole file legacy, and every record
	// key in it is migrated by stripping the type name alone, preserving
	// leading-colon IDs. A markerless file with no such key is read as
	// format 2, which keeps files written by the unmarked format 2 writer
	// readable; a legacy file whose record IDs all start with a colon is
	// byte-identical to a format 2 file, so that one case needs the caller
	// to say so through the fileFormat option. In a file identified as
	// format 2, a stray legacy-form
	// key is still migrated, and a key already in the new form wins over
	// it for the same record.
	const typeOfKey = (key: string) => SIGNAL_DATA_TYPES.find(candidate => key.startsWith(candidate))
	const isLegacyFile =
		store[FORMAT_VERSION_KEY] !== FORMAT_VERSION &&
		(options.fileFormat === 'legacy' ||
			(options.fileFormat !== 'current' &&
				Object.keys(store).some(key => {
					const type = typeOfKey(key)
					return type !== undefined && !key.startsWith(`${type}:`)
				})))
	// Collect before assigning: in a legacy file the migrated form of one
	// key (`sessionfoo` to `session:foo`) is itself a legacy key still
	// waiting to migrate, so assigning in place would clobber it.
	const migrated: [string, unknown][] = []
	for (const key of Object.keys(store)) {
		if (key === 'creds' || key === FORMAT_VERSION_KEY) continue
		const type = typeOfKey(key)
		if (!type) continue
		if (!isLegacyFile && key.startsWith(`${type}:`)) continue
		migrated.push([`${type}:${key.slice(type.length)}`, store[key]])
		delete store[key]
	}

	for (const [key, value] of migrated) {
		if (!(key in store)) {
			store[key] = value
		}
	}

	// Migrated keys and a newly stamped marker only exist in memory until a
	// flush lands them; without a dirty mark an immediate flush would be a
	// no-op and the next open would read the file in its old form again.
	// The dirty mark is only for a reading the file itself proved (legacy
	// evidence, so keys migrated) or the caller stated (`'current'`).
	// An ambiguous markerless file opened without the option is read as
	// current in memory, but stamping that guess onto disk on a debounce
	// timer would destroy the caller's chance to reopen it as legacy, so
	// it stays clean until an actual change is written; that write stamps
	// the marker with the reading then in effect, as every write does.
	const migrationPending =
		loadedFromFile &&
		(migrated.length > 0 || (store[FORMAT_VERSION_KEY] !== FORMAT_VERSION && options.fileFormat === 'current'))
	store[FORMAT_VERSION_KEY] = FORMAT_VERSION

	if (!isRecord(store.creds)) {
		store.creds = initAuthCreds()
	}

	const creds = store.creds as AuthenticationCreds

	let version = migrationPending ? 1 : 0
	let savedVersion = 0
	let timer: ReturnType<typeof setTimeout> | undefined
	let flushFailures = 0

	const schedule = (isRetry = false) => {
		if (timer) return
		timer = setTimeout(() => {
			timer = undefined
			flush().catch(error => {
				logger?.error(
					{ err: error, filePath, flushFailures },
					flushFailures <= MAX_FLUSH_RETRIES
						? 'failed to flush auth state, retry scheduled'
						: 'failed to flush auth state, retries exhausted until the next explicit flush'
				)
			})
		}, flushDelayMs)
		// A retry timer must not keep an otherwise finished process alive
		// for a write that keeps failing; the state stays dirty and an
		// explicit flush or a reopen still lands or surfaces it.
		if (isRetry) timer.unref?.()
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
				flushFailures = 0
				if (version === savedVersion && shared.flush?.run === flush) {
					shared.flush = undefined
				}
			} catch (error) {
				// Stay dirty and try again after the debounce window, a
				// bounded number of times; the caller of an explicit flush
				// still sees the failure, and once retries are exhausted
				// the next explicit flush or reopen retries from here.
				flushFailures++
				if (flushFailures <= MAX_FLUSH_RETRIES) schedule(true)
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

	// Initialization succeeded, so this instance takes ownership; see the
	// handoff above for why it is not taken any earlier.
	shared.owner = WeakRefImpl ? new WeakRefImpl(ownerToken) : undefined
	shared.pendingInitializers--
	if (migrationPending) {
		// Register the pending migration only now that ownership has
		// transferred, so a reopen lands it even if this instance is dropped
		// before its debounce fires.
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
						if (key !== 'creds' && key !== FORMAT_VERSION_KEY) delete store[key]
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
