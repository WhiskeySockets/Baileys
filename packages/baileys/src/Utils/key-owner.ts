/// <reference lib="es2021.weakref" />
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import type {
	AuthenticationCreds,
	AuthenticationState,
	SignalDataSet,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction
} from '../Types'
import { DisconnectReason } from '../Types'
import type { ILogger } from './logger'
import type { ReadText } from './open-messages'

/*
 * An app makes a new socket as soon as the old one reports its close, and the old one can still be saving then. So the
 * keys of a login have one owner: the socket that logged in last. Before it reads a key it waits for what the others
 * still save, and they save nothing after that.
 */

/** How long a new socket waits at most, for all older ones together */
const MAX_HANDOVER_MS = 10_000
/** A socket can stay without its login for days */
const MAX_CHANGED_IDS = 1_000

export type KeysUser = {
	login: Login
	/** It is destroyed, or the next socket stopped waiting for it. Only its open messages can still save new keys then */
	isLate: boolean
	/** How often a next socket stopped waiting for it. What it began to save before that is never tried again */
	givenUp: number
	/** The `turn` of its login that it knows. If another socket took the login since, what this one read can be old */
	turn: number
	readonly onLost: () => void
	/** Each ends the wait for the next try of a save that failed */
	retryWaits?: Set<() => void>
	/** until the older sockets are done */
	handover?: Promise<void>
	/** The messages it reads. It can save keys as long as the next socket waits for one, as a message can need several */
	readonly messages: Set<Promise<void>>
}
export type Login = {
	owner?: KeysUser
	/** goes up when a socket takes it */
	turn: number
	/** all transactions, saves and open messages that the next socket waits for */
	readonly running: Map<Promise<unknown>, KeysUser>
	/**
	 * the caches, and the records that were saved past them since they were last looked at, unless there are too many.
	 * The app can drop a cache at any time, so this doesn't keep it in memory
	 */
	readonly changed: Map<WeakRef<object>, Set<string> | undefined>
	/** what was read of messages that the app doesn't have yet */
	readonly unread: Map<string, ReadText[]>
}

/** By identity key and account, as an app can open its store again for every socket */
export const logins = new Map<string, WeakRef<Login>>()
const goneLogins = new FinalizationRegistry<string>(id => {
	if (!logins.get(id)?.deref()) logins.delete(id)
})

const getLoginId = ({ signedIdentityKey, me }: AuthenticationCreds) =>
	// login data without a key can't log in, and belongs to nobody else
	Buffer.from(signedIdentityKey?.public ?? randomBytes(32)).toString('base64') + (me?.id ?? '')

const getLogin = (creds: AuthenticationCreds) => {
	const id = getLoginId(creds)
	let login = logins.get(id)?.deref()
	if (!login) {
		login = { turn: 0, running: new Map(), changed: new Map(), unread: new Map() }
		logins.set(id, new WeakRef(login))
		goneLogins.register(login, id)
	}

	return login
}

/** A cache in front of a store. An app can use it for several sockets, or put another one in front of it */
export type KeyCache = {
	readonly store: SignalKeyStore
	/** What has the values. An app can put the same one in front of its store for every socket */
	readonly values: object
	/** Uses the values of these records, or of all, no more. Their IDs are `type.id` */
	readonly forget: (recordIds?: Set<string>) => void
}
export const keyCaches = new WeakMap<SignalKeyStore, KeyCache>()

/** The login of each cache, which stays in memory for as long as the cache does, and its key in `changed` */
const followed = new WeakMap<object, { ref: WeakRef<object>; login: Login }>()

/** Begins to note what is saved past a cache. If it had another login before, everything in it can be old */
const follow = (login: Login, { values }: KeyCache) => {
	const before = followed.get(values)
	if (before?.login === login) return before.ref
	const ref = before?.ref ?? new WeakRef(values)
	login.changed.set(ref, before ? undefined : new Set())
	before?.login.changed.delete(ref)
	followed.set(values, { ref, login })
	return ref
}

/** Drops what is remembered of the keys of a socket apart from that cache */
export const memoryResets = new WeakMap<SignalKeyStore, () => void>()

const users = new WeakMap<SignalKeyStore, { user: KeysUser; store: SignalKeyStore }>()
/** The store behind the keys of a socket, as an app can pass `sock.authState.keys` on to its next socket */
export const getKeySource = (keys: SignalKeyStore) => users.get(keys)?.store ?? keys
export const getKeysUser = (keys: SignalKeyStore) => users.get(keys)?.user

/** Whether no other socket had the login since this one did. Also when that one is gone, it can have saved newer keys */
const isCurrent = ({ login, turn }: KeysUser) => login.turn === turn
export const ownsLogin = (user: KeysUser) =>
	user.login.owner ? user.login.owner === user : !user.isLate && isCurrent(user)
const hasOpenMessages = ({ login, messages }: KeysUser) => [...messages].some(message => login.running.has(message))

/** Waits before a failed save is tried again, but no longer than until its socket ends or the next one logs in */
export const waitForRetry = (store: SignalKeyStore, ms: number) =>
	new Promise<void>(resolve => {
		const waits = getKeysUser(store)?.retryWaits
		const finish = () => {
			clearTimeout(timer)
			waits?.delete(finish)
			resolve()
		}

		const timer = setTimeout(finish, ms)
		waits?.add(finish)
	})

const tryAgain = (user: KeysUser) => user.retryWaits?.forEach(finish => finish())

const canSave = (user: KeysUser) => ownsLogin(user) || hasOpenMessages(user)

/** Waits until there are none left, but not for longer than `limitMs` */
export const waitFor = (getOperations: () => Promise<unknown>[], limitMs: number) =>
	new Promise<void>(resolve => {
		let isOver = false
		const finish = () => {
			isOver = true
			clearTimeout(timer)
			resolve()
		}

		const timer = setTimeout(finish, limitMs)
		const next = () => {
			const operations = isOver ? [] : getOperations()
			if (operations.length) void Promise.allSettled(operations).then(next)
			else finish()
		}

		next()
	})

const assertMine = (isMine: boolean) => {
	if (!isMine) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
}

/** The next socket waits for it */
const track = <T>(user: KeysUser, operation: Promise<T>) => {
	const { running } = user.login
	running.set(operation, user)
	// what this returns must fail as well, as a failure that nobody handles has to be seen
	return operation.then(
		result => {
			running.delete(operation)
			return result
		},
		error => {
			running.delete(operation)
			throw error
		}
	)
}

/** Calls the work of a transaction when it is its turn */
type Start<T> = (work: () => Promise<T>) => Promise<T>

const begin = <T>(user: KeysUser, start: Start<T>, work: () => Promise<T>) => {
	const { running } = user.login
	const operation = start(async () => {
		assertMine(canSave(user))
		const result = await work()
		// the next socket stopped waiting for this one, which can have its login back since
		assertMine(running.has(operation))
		return result
	})
	return track(user, operation)
}

/**
 * Makes the keys of a socket, which it can change only while it owns them.
 *
 * @param onLost - called when another socket becomes the owner
 */
export const makeSocketKeys = (
	auth: AuthenticationState,
	addTransactions: (store: SignalKeyStore) => SignalKeyStoreWithRecordTransaction,
	onLost: () => void,
	logger?: ILogger
) => {
	const store = getKeySource(auth.keys)
	const caches: KeyCache[] = []
	for (let cache = keyCaches.get(store); cache; cache = keyCaches.get(cache.store)) caches.push(cache)
	const me: KeysUser = {
		login: getLogin(auth.creds),
		isLate: false,
		givenUp: 0,
		turn: 0,
		onLost,
		messages: new Set()
	}
	me.turn = me.login.turn
	for (const cache of caches) follow(me.login, cache)

	/** The saves that failed, with `givenUp` when they began. Their transactions try them again after a while */
	let failed: WeakMap<SignalDataSet, number> | undefined

	const save: SignalKeyStore['set'] = async data => {
		const { givenUp } = me
		try {
			await store.set(data)
		} catch (error) {
			// another socket waits for this one then, and has let it try again already
			assertMine(!me.login.owner || me.login.owner === me || hasOpenMessages(me))
			failed ??= new WeakMap()
			failed.set(data, givenUp)
			me.retryWaits ??= new Set()
			throw error
		} finally {
			for (const [ref, recordIds] of me.login.changed) {
				const values = ref.deref()
				if (!values) me.login.changed.delete(ref)
				// it went through its own
				if (!values || caches.some(cache => cache.values === values)) continue

				for (const [type, records] of Object.entries(data)) {
					for (const id in records) recordIds?.add(`${type}.${id}`)
				}

				if (recordIds && recordIds.size > MAX_CHANGED_IDS) me.login.changed.set(ref, undefined)
			}
		}
	}

	const saves: SignalKeyStore = {
		get: (type, ids) => store.get(type, ids),
		set: data => {
			const tried = failed?.get(data)
			const isRetry = tried !== undefined
			if (me.isLate && !hasOpenMessages(me)) {
				// the next socket reads it itself then
				const isOfMessage = data.session || data['sender-key']
				assertMine(isRetry && !isOfMessage)
				// The app may delete the login data after the close, or link another account with the same store. So this is
				// tried again later, and saved only if the next socket of this login is there
				if (!me.login.owner) throw new Boom('The socket has ended')
			}

			assertMine(!isRetry || tried === me.givenUp)
			return save(data)
		}
	}
	// not with spreads: V8 is slower with every message then
	if (store.list) saves.list = type => store.list!(type)
	if (store.listIds) saves.listIds = type => store.listIds!(type)
	const source = { user: me, store }
	users.set(saves, source)
	const inner = addTransactions(saves)

	/** Makes this socket the owner */
	const takeOver = () => {
		const login = getLogin(auth.creds)
		if (me.login !== login) {
			// it was paired with an account since
			if (me.login.owner === me) me.login.owner = undefined
			me.login = login
		}

		if (login.owner === me) return
		// at once, as what is remembered is found without a read, which would wait for the older sockets
		memoryResets.get(keys)?.()
		login.owner?.onLost()
		login.owner = me
		me.turn = ++login.turn
		me.isLate = false
		// now, as a later try could still run when this one goes on
		for (const user of login.running.values()) tryAgain(user)
		const older = new Map<Promise<unknown>, KeysUser>()
		const getOlder = () => {
			const running = [...login.running].filter(([, user]) => user !== me && user !== login.owner)
			for (const [operation, user] of running) older.set(operation, user)
			return running.map(([operation]) => operation)
		}

		const current = waitFor(getOlder, MAX_HANDOVER_MS).then(() => {
			for (const [operation, user] of older) {
				if (user !== login.owner && login.running.delete(operation)) {
					user.isLate = true
					user.givenUp++
				}
			}

			for (const cache of caches) {
				const ref = follow(login, cache)
				cache.forget(login.changed.get(ref))
				login.changed.set(ref, new Set())
			}

			if (me.handover === current) me.handover = undefined
		})
		me.handover = current
	}

	/** Calls `go` with whether this socket can save. Nothing gets in between, so the next one waits for what that begins */
	const whenMyTurn = async <T>(go: (isMine: boolean) => T | Promise<T>) => {
		if (!me.login.owner && !me.isLate) takeOver()
		while (me.handover) await me.handover
		return go(canSave(me))
	}

	/**
	 * Runs a transaction. This is called for each message, so it makes no promise of its own when there is nothing to
	 * wait for.
	 */
	const run = <T>(start: Start<T>, work: () => Promise<T>): Promise<T> => {
		// a part of one that runs already
		if (inner.isInTransaction()) return start(work)
		if (me.handover || me.login.owner !== me) {
			return whenMyTurn(isMine => {
				assertMine(isMine)
				return begin(me, start, work)
			})
		}

		return begin(me, start, work)
	}

	const saveOutside = (data: SignalDataSet) =>
		whenMyTurn(isMine => {
			if (isMine) return track(me, Promise.resolve(inner.set(data)))
			// Without another socket since, nothing newer can be there. The secret of a message never changes
			if (isCurrent(me) || Object.keys(data).join() === 'message-secret') {
				return track(me, Promise.resolve(save(data)))
			}

			// an app can call this without a catch, such as when it hears of the close
			logger?.warn({ types: Object.keys(data) }, 'did not save keys, as another socket has logged in')
		})

	const read: SignalKeyStore['get'] = (type, ids) =>
		me.handover ? me.handover.then(() => read(type, ids)) : inner.get(type, ids)

	const keys: SignalKeyStoreWithRecordTransaction = {
		...inner,
		get: read,
		set: data => (inner.isInTransaction() ? inner.set(data) : saveOutside(data)),
		transaction: (work, key) => run(start => inner.transaction(start, key), work),
		transactWith: (scope, work) => run(start => inner.transactWith(scope, start), work)
	}
	users.set(keys, source)

	/**
	 * Call it when the socket is destroyed. Waits for what it still saves, and for its messages as long as it saves
	 * something. What isn't being saved by then never is, so the next socket can read the message.
	 */
	const leave = async (limitMs: number) => {
		const getMine = () => {
			const mine = [...me.login.running].filter(([, user]) => user === me).map(([operation]) => operation)
			const isSaving = mine.some(operation => !me.messages.has(operation as Promise<void>))
			return isSaving ? [...mine, ...me.messages] : []
		}

		tryAgain(me)
		await waitFor(getMine, limitMs)
		me.isLate = true
		if (me.login.owner === me) me.login.owner = undefined
		// a message that was taken just now reaches the app
		if (me.messages.size) await new Promise(resolve => setImmediate(resolve))
	}

	return { keys, takeOver, leave }
}
