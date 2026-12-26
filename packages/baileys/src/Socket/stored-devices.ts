import { randomBytes } from 'crypto'
import type { AuthenticationState } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { md5 } from '../Utils/crypto'
import { unixTimestampSeconds } from '../Utils/generics'
import type { ILogger } from '../Utils/logger'
import { makeMutex } from '../Utils/make-mutex'
import { areJidsSameUser, type FullJid, isLidUser, isPnUser, jidDecode, jidEncode } from '../WABinary'
import { contactHash, deviceCacheKey } from './device-cache'

/** Enough for a restart. WhatsApp Web keeps its lists for 28 days (WAWebAdvDeviceInfoCheckJob). */
const MAX_AGE_SECONDS = 24 * 60 * 60
const isDevice = (entry: unknown) => typeof entry === 'string' && /^\d+$/.test(entry)

/**
 * Keeps the device lists of direct chats, so that the first message after a start needs no query
 * (WAWebDBDeviceListFanout). They are `device-list` records under the full JID. Records under a phone number alone are
 * for session migration.
 *
 * Each list carries a mark that is also in our own record, and without it there none of the lists is used. That is how
 * all of them are dropped at once. Releases up to 7.3.1 do it too: they don't know these lists and don't update them, but
 * replace our own record at each login.
 */
export const makeStoredDevices = (logger: ILogger) => {
	let auth: AuthenticationState | undefined
	let lidMapping: SignalRepositoryWithLIDStore['lidMapping'] | undefined
	/** all notifications that waited for us have arrived */
	let isCaughtUp = false
	let isClosed = false
	/** changes whose lists are not deleted yet */
	let openDeletions = 0
	/** goes up with each change and each connection */
	let version = 0
	const writes = makeMutex()

	const ownUser = () => jidDecode(auth?.creds.me?.id)?.user
	const isOwnKey = (key: string) =>
		areJidsSameUser(key, auth!.creds.me!.id) || areJidsSameUser(key, auth!.creds.me!.lid)
	const isCurrent = (since: number) => isCaughtUp && !openDeletions && version === since

	/** Lists from before a logout must not be used after the next one, also if the app keeps its keys */
	const markPrefix = () => {
		const { me, account } = auth!.creds
		// bytes after a login, and base64 when the credentials were loaded from JSON
		const signature: unknown = account?.deviceSignature
		const text = signature instanceof Uint8Array ? Buffer.from(signature).toString('base64') : JSON.stringify(signature)
		const pairing = Buffer.from(md5(Buffer.from(me!.id + (typeof signature === 'string' ? signature : text))))
			.toString('hex')
			.slice(0, 8)
		return `mark:${pairing}:`
	}

	/** Reads lists together with our own record: our devices, and the mark */
	const readRecords = async (keys: string[]) => {
		const user = ownUser()!
		const rows = await auth!.keys.get('device-list', [...keys, user])
		const row: unknown[] = Array.isArray(rows[user]) ? rows[user] : []
		const mark = row.find(entry => typeof entry === 'string' && entry.startsWith(markPrefix())) as string | undefined
		return { rows, devices: row.filter(isDevice) as string[], mark }
	}

	const parse = (key: string, row: unknown[] | undefined, mark: string | undefined) => {
		if (!mark || !Array.isArray(row) || !row.every(entry => typeof entry === 'string')) return
		const [head, ...entries] = row
		if (!head?.startsWith(`${mark}:`) || !entries.every(entry => /^\d+h?$/.test(entry))) return
		const age = unixTimestampSeconds() - Number(head.slice(mark.length + 1))
		if (!(age >= 0 && age < MAX_AGE_SECONDS)) return
		const { user, server } = jidDecode(key)!
		return entries.map((entry): FullJid => {
			const device = parseInt(entry)
			const isLid = server === 'lid'
			const deviceServer = entry.endsWith('h') ? (isLid ? 'hosted.lid' : 'hosted') : server
			return { ...jidDecode(jidEncode(user, deviceServer))!, device }
		})
	}

	/** The app may delete its store after `end()`, so what still waits then is not written */
	const write = async (rows: Record<string, string[] | null>) => {
		if (isClosed) throw new Error('the socket has ended')
		await auth!.keys.set({ 'device-list': rows })
	}

	const toRows = (lists: Record<string, FullJid[]>, mark: string) =>
		Object.fromEntries(
			Object.entries(lists).map(([key, list]) => {
				const devices = list.map(({ device, server }) => `${device ?? 0}${server.startsWith('hosted') ? 'h' : ''}`)
				return [key, [`${mark}:${unixTimestampSeconds()}`, ...devices]]
			})
		)

	/** @returns the keys of a user by phone number and by LID, or nothing if the LID is not known */
	const findKeys = async (jids: (string | undefined)[]) => {
		const keys = new Set<string>()
		for (const jid of jids) {
			const decoded = jidDecode(jid)
			if (!decoded) continue
			const key = deviceCacheKey(decoded)
			keys.add(key)
			const other = isPnUser(key)
				? await lidMapping!.getLIDForPN(key, { useUSync: false })
				: await lidMapping!.getPNForLID(key)
			if (other) keys.add(deviceCacheKey(jidDecode(other)!))
		}

		return [...keys].some(key => isLidUser(key)) ? keys : undefined
	}

	return {
		attach(state: AuthenticationState, mapping: SignalRepositoryWithLIDStore['lidMapping']) {
			auth = state
			lidMapping = mapping
		},
		/** WhatsApp has sent all that waited for us. WhatsApp Web sends nothing before that (WAWebOfflineResumeSendBarrier). */
		caughtUp() {
			isCaughtUp = true
		},
		connectionEnded() {
			isCaughtUp = false
			version += 1
		},
		close() {
			isClosed = true
		},
		/** To be passed on with what is looked up after it */
		getVersion: () => version,
		isCurrent,

		/** @returns the lists that can be used, by key. It never fails: other lists are looked up. */
		async read(keys: string[]) {
			const since = version
			const lists: Record<string, FullJid[]> = {}
			if (!isCurrent(since) || !ownUser()) return lists
			try {
				const { rows, mark } = await readRecords(keys)
				if (!isCurrent(since)) return lists
				for (const key of keys) {
					const devices = parse(key, rows[key], mark)
					if (devices?.length) lists[key] = devices
				}
			} catch (err) {
				logger.warn({ err }, 'failed to read stored device lists')
			}

			return lists
		},

		/**
		 * Saves what was looked up, in one go. It never fails.
		 *
		 * @param byNumber - devices by phone number, for session migration. Our own record keeps its mark.
		 * @param lists - the lists of a direct chat, which are left out if something has changed `since` they were asked for
		 */
		async save(byNumber: Record<string, string[]>, lists: Record<string, FullJid[]> | undefined, since: number) {
			const user = ownUser()
			const canSaveLists = () => !!lists && !!user && isCurrent(since)
			if (!Object.keys(byNumber).length && !canSaveLists()) return
			try {
				await writes.mutex(async () => {
					const update = { ...byNumber }
					const ownDevices = user ? byNumber[user] : undefined
					const record =
						ownDevices || canSaveLists()
							? await readRecords([]).catch(err => logger.warn({ err }, 'failed to read our own device list'))
							: undefined
					if (record) {
						let { mark } = record
						// session migration takes our record as complete, so a new one needs our devices
						let devices = ownDevices ?? record.devices
						if (canSaveLists()) {
							const ourList = Object.entries(lists!).find(([key]) => isOwnKey(key))?.[1]
							if (!devices.length) devices = ourList?.map(({ device }) => String(device ?? 0)) ?? []
							if (devices.length) mark ??= `${markPrefix()}${randomBytes(4).toString('hex')}`
							if (mark) Object.assign(update, toRows(lists!, mark))
						}

						if (ownDevices || mark !== record.mark) update[user!] = mark ? [...devices, mark] : devices
					}

					if (Object.keys(update).length) await write(update)
				})
			} catch (err) {
				logger.warn({ err }, 'failed to store user device lists')
			}
		},

		/**
		 * Deletes the lists of a user whose devices have changed, and all lists if it isn't certain which ones that are.
		 * After a failure it goes on trying. No stored list is used and none is saved meanwhile.
		 *
		 * @param jids - addresses of the user
		 * @param hash - names the user too, by phone number or by LID (WAWebContactsDbLidMigrationUtils)
		 * @returns when they are deleted. It never rejects.
		 */
		async forget(jids: (string | undefined)[], hash?: string) {
			openDeletions += 1
			version += 1
			const tryOnce = async () => {
				const { devices, mark } = await readRecords([])
				if (!mark) return
				const keys = await findKeys(jids)
				const isCertain = keys && (!hash || [...keys].some(key => contactHash(jidDecode(key)!.user) === hash))
				await write(isCertain ? Object.fromEntries([...keys].map(key => [key, null])) : { [ownUser()!]: devices })
			}

			for (let wait = 1000; ; wait = Math.min(wait * 2, 60_000)) {
				try {
					await writes.mutex(tryOnce)
					break
				} catch (err) {
					// not acked then, so it comes again after a start
					if (isClosed) await new Promise(() => {})
					logger.warn({ err }, 'failed to delete changed device lists, trying again')
				}

				await new Promise(resolve => setTimeout(resolve, wait).unref())
			}

			openDeletions -= 1
		}
	}
}

export type StoredDevices = ReturnType<typeof makeStoredDevices>
