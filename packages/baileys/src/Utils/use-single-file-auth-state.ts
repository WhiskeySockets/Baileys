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
 * Record types whose name is a prefix of another type's name. Keys are stored
 * flat as `${type}${id}`, so enumerating the shorter type must skip records
 * that belong to the longer one.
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

type SharedFile = {
	mutex: Mutex
	flush?: () => Promise<void>
}

// One mutex per file path so two calls for the same file in one process do
// not write over each other. Each call still reads its own snapshot, so use
// a single live instance per file; reopen only after the previous owner is
// done with it.
const sharedFiles = new Map<string, SharedFile>()

const errorCode = (error: unknown): string | undefined => {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = (error as { code: unknown }).code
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
	// Let a previous owner of this file land its pending writes before
	// reading, so the snapshot below is not stale by one debounce window.
	await shared.flush?.().catch(() => {})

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
			if (version === savedVersion) return
			const flushing = version
			const tempPath = `${filePath}.temp`
			try {
				const handle = await open(tempPath, 'w')
				try {
					await handle.writeFile(JSON.stringify(store, BufferJSON.replacer))
					await handle.datasync()
				} finally {
					await handle.close()
				}

				await rename(tempPath, filePath)
				savedVersion = flushing
			} catch (error) {
				// Stay dirty and try again after the debounce window; the
				// caller of an explicit flush still sees the failure.
				schedule()
				throw error
			}
		})
	}

	shared.flush = flush

	const recordKey = (type: keyof SignalDataTypeMap, id: string) => `${type}${id}`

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
		const ids: string[] = []
		for (const key of Object.keys(store)) {
			if (!key.startsWith(type)) continue
			// A longer type name that also prefixes this key owns the record.
			if (SIGNAL_DATA_TYPES.some(other => other !== type && other.startsWith(type) && key.startsWith(other))) {
				continue
			}

			ids.push(key.slice(type.length))
		}

		return ids
	}

	const markDirty = () => {
		version++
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
			return flush()
		},
		flush
	}
}
