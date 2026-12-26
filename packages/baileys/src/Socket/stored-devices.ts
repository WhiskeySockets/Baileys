import { randomBytes } from 'crypto'
import type { AuthenticationState } from '../Types'
import { md5 } from '../Utils/crypto'
import { unixTimestampSeconds } from '../Utils/generics'
import type { ILogger } from '../Utils/logger'
import { makeMutex } from '../Utils/make-mutex'
import { areJidsSameUser, type FullJid, jidDecode, jidEncode } from '../WABinary'
import { contactHash } from './device-cache'

/** WhatsApp Web asks again for lists of this age (WAWebAdvDeviceInfoCheckJob) */
const MAX_AGE_SECONDS = 28 * 24 * 60 * 60
/** Changes that named the person only by a hash. With more of them, all lists are looked up again. */
const MAX_HASHES = 200
const isDevice = (entry: string) => /^\d+$/.test(entry)

/** Our own `device-list` record: our devices, and what the other lists are checked against */
type OwnRecord = { devices: string[]; mark?: string; hashes: Map<string, number> }

/**
 * Keeps the device lists of direct chats, so that the first message after a start needs no query
 * (WAWebDBDeviceListFanout). They are `device-list` records under the full JID. Records under a phone number alone are
 * for session migration.
 *
 * Releases up to 7.3.1 don't know these records and don't update them, but replace our own record at each login. So each
 * list carries a mark that is also in our own record: once that is gone, none of the lists is used.
 */
export const makeStoredDevices = (logger: ILogger) => {
	let auth: AuthenticationState | undefined
	let own: OwnRecord | undefined
	/** all notifications that waited for us have arrived */
	let isCaughtUp = false
	let isClosed = false
	/** changes that have arrived and are not saved yet */
	let openChanges = 0
	/** goes up with each change and each connection */
	let version = 0
	let connection = 0
	const writes = makeMutex()

	const ownUser = () => jidDecode(auth?.creds.me?.id)?.user
	const isOwnKey = (key: string) =>
		areJidsSameUser(key, auth!.creds.me!.id) || areJidsSameUser(key, auth!.creds.me!.lid)
	const isCurrent = (since: number) => isCaughtUp && !openChanges && version === since

	/** Lists from before a logout must not be used after the next one, also if the app keeps its keys */
	const markPrefix = () => {
		const { me, account } = auth!.creds
		const signature = account?.deviceSignature
		const bytes = signature instanceof Uint8Array ? signature : Buffer.from(JSON.stringify(signature ?? null))
		const pairing = Buffer.from(md5(Buffer.concat([Buffer.from(me!.id), bytes])))
			.toString('hex')
			.slice(0, 8)
		return `mark:${pairing}:`
	}

	const readRecords = async (ids: string[]) => {
		const user = ownUser()!
		const started = connection
		const rows = await auth!.keys.get('device-list', own ? ids : [...ids, user])
		let record = own
		if (!record) {
			const row = Array.isArray(rows[user]) ? rows[user] : []
			const mark = row.find(entry => entry.startsWith(markPrefix()))
			record = { devices: row.filter(isDevice), mark, hashes: new Map() }
			for (const entry of mark ? row : []) {
				const [type, hash, seconds] = entry.split(':')
				if (type === 'hash') record.hashes.set(hash!, Number(seconds))
			}

			// another release may have run between two connections
			if (started === connection) own = record
		}

		return { rows, record }
	}

	const ownRow = ({ devices, mark, hashes }: OwnRecord) =>
		mark ? [...devices, mark, ...[...hashes].map(([hash, seconds]) => `hash:${hash}:${seconds}`)] : devices

	const parse = (key: string, row: string[] | undefined, { mark, hashes }: OwnRecord) => {
		if (!mark || !Array.isArray(row) || !row[0]?.startsWith(`${mark}:`)) return
		const { user, server } = jidDecode(key)!
		const savedAt = Number(row[0].slice(mark.length + 1))
		const age = unixTimestampSeconds() - savedAt
		if (!(age >= 0 && age < MAX_AGE_SECONDS) || savedAt <= (hashes.get(contactHash(user)) ?? 0)) return
		const entries = row.slice(1)
		if (!entries.every(entry => /^\d+h?$/.test(entry))) return
		return entries.map((entry): FullJid => {
			const device = parseInt(entry)
			const isLid = server === 'lid'
			const deviceServer = entry.endsWith('h') ? (isLid ? 'hosted.lid' : 'hosted') : server
			return { ...jidDecode(jidEncode(user, deviceServer))!, device }
		})
	}

	const withHash = ({ devices, mark, hashes }: OwnRecord, hash: string): OwnRecord => {
		const now = unixTimestampSeconds()
		const kept = new Map([...hashes].filter(([, seconds]) => now - seconds <= MAX_AGE_SECONDS)).set(hash, now)
		return kept.size > MAX_HASHES ? { devices, hashes: new Map() } : { devices, mark, hashes: kept }
	}

	/** Until the returned function is called, no stored list is used and none is saved */
	const holdForChange = () => {
		openChanges += 1
		version += 1
		let isOpen = true
		return () => {
			if (isOpen) openChanges -= 1
			isOpen = false
		}
	}

	return {
		attach(state: AuthenticationState) {
			auth = state
		},
		/** WhatsApp has sent all that waited for us. WhatsApp Web sends nothing before that (WAWebOfflineResumeSendBarrier). */
		caughtUp() {
			isCaughtUp = true
		},
		connectionEnded() {
			isCaughtUp = false
			own = undefined
			connection += 1
			version += 1
		},
		close() {
			isClosed = true
		},
		holdForChange,
		/** To be passed on with what is looked up after it */
		getVersion: () => version,
		isCurrent,

		/** @returns the lists that can be used, by key. It never fails: other lists are looked up. */
		async read(keys: string[]) {
			const since = version
			const lists: Record<string, FullJid[]> = {}
			if (!isCurrent(since) || !ownUser()) return lists
			try {
				const { rows, record } = await readRecords(keys)
				if (!isCurrent(since)) return lists
				for (const key of keys) {
					const devices = parse(key, rows[key], record)
					if (devices?.length) lists[key] = devices
				}
			} catch (err) {
				logger.warn({ err }, 'failed to read stored device lists')
			}

			return lists
		},

		/** Saves the lists that were looked up, unless something has changed `since` then. Nobody waits for it. */
		save(lists: Record<string, FullJid[]>, since: number) {
			if (!isCurrent(since) || !ownUser()) return
			writes
				.mutex(async () => {
					if (!isCurrent(since)) return
					const { record } = await readRecords([])
					if (!isCurrent(since)) return
					let { devices } = record
					const mark = record.mark ?? `${markPrefix()}${randomBytes(4).toString('hex')}`
					const update: { [id: string]: string[] } = {}
					for (const [key, list] of Object.entries(lists)) {
						update[key] = [`${mark}:${unixTimestampSeconds()}`]
						for (const { device, server } of list) {
							update[key].push(`${device ?? 0}${server.startsWith('hosted') ? 'h' : ''}`)
						}
					}

					if (!record.mark) {
						// session migration takes our record as complete, so a new one needs our devices
						const ourList = Object.entries(lists).find(([key]) => isOwnKey(key))?.[1]
						if (!devices.length) devices = ourList?.map(({ device }) => String(device ?? 0)) ?? []
						if (!devices.length) return
						update[ownUser()!] = ownRow({ ...record, devices, mark })
					}

					await auth!.keys.set({ 'device-list': update })
					record.mark = mark
					record.devices = devices
				})
				.catch(err => logger.warn({ err }, 'failed to save device lists'))
		},

		/** Saves our own devices for session migration, and keeps the mark */
		saveOwn(devices: string[]) {
			return writes.mutex(async () => {
				const { record } = await readRecords([])
				if (record.devices.join() === devices.join()) return
				await auth!.keys.set({ 'device-list': { [ownUser()!]: ownRow({ ...record, devices }) } })
				record.devices = devices
			})
		},

		/**
		 * Deletes lists that have changed. `hash` is for a change that names nobody we know. After a failed save it goes on
		 * trying, and no stored list is used meanwhile.
		 *
		 * @returns nothing when they are deleted, and what to wait for when the first try failed
		 */
		forget(keys: Iterable<string>, hash?: string): Promise<{ deleted: Promise<void> } | undefined> {
			const release = holdForChange()
			const deleted = Object.fromEntries([...keys].map(key => [key, null]))
			const tryOnce = () =>
				writes.mutex(async () => {
					const { record } = await readRecords([])
					if (!record.mark) return
					const changed = hash ? withHash(record, hash) : record
					await auth!.keys.set({
						'device-list': hash ? { ...deleted, [ownUser()!]: ownRow(changed) } : deleted
					})
					record.mark = changed.mark
					record.hashes = changed.hashes
				})
			const repeat = async () => {
				for (let wait = 1000; ; wait = Math.min(wait * 2, 60_000)) {
					await new Promise(resolve => setTimeout(resolve, wait).unref())
					// never settles then
					if (isClosed) await new Promise(() => {})
					try {
						await tryOnce()
						return
					} catch (err) {
						logger.warn({ err }, 'failed to delete changed device lists again')
					}
				}
			}

			return tryOnce().then(
				() => void release(),
				err => {
					logger.warn({ err }, 'failed to delete changed device lists')
					return { deleted: repeat().then(release) }
				}
			)
		}
	}
}

export type StoredDevices = ReturnType<typeof makeStoredDevices>
