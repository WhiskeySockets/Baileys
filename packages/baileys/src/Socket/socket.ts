import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import { URL } from 'url'
import {
	DEF_CALLBACK_PREFIX,
	DEF_TAG_PREFIX,
	INITIAL_PREKEY_COUNT,
	MIN_PREKEY_COUNT,
	NOISE_WA_HEADER,
	OFFLINE_BATCH_DEBOUNCE_MS,
	OFFLINE_BATCH_SIZE,
	PROCESSABLE_HISTORY_TYPES,
	TimeMs,
	UPLOAD_TIMEOUT
} from '../Defaults'
import { makeLibSignalRepository } from '../Signal/libsignal'
import { storesMemberPairs } from '../Signal/lid-mapping'
import {
	type AuthenticationCreds,
	type ConnectionState,
	type CoreEventSink,
	type DisconnectInitiator,
	type LIDMapping,
	type MediaConnInfo,
	type NewChatMessageCapInfo,
	type NewChatThreadCapInfo,
	QueryIds,
	ReachoutTimelockEnforcementType,
	type ReachoutTimelockState,
	type ReconnectPolicy,
	type SocketConfig,
	type SocketEndHandler,
	type SocketStatus,
	type WASocketConnection
} from '../Types'
import { DisconnectReason, XWAPaths } from '../Types'
import {
	addTransactionCapability,
	aesEncryptCTR,
	buildPairingQRData,
	bytesToCrockford,
	configureSuccessfulPairing,
	Curve,
	DEF_MEDIA_HOST,
	defaultReconnectPolicy,
	derivePairingCodeKey,
	generateLoginNode,
	generateMdTagPrefix,
	generateRegistrationNode,
	getCodeFromWSError,
	getErrorCodeFromStreamError,
	getNextPreKeysNode,
	getPairingCodePlatform,
	getPreKeys,
	makeEventBuffer,
	makeNoiseHandler,
	promiseTimeout,
	signedKeyPair,
	unixTimestampSeconds,
	xmppSignedPreKey
} from '../Utils'
import {
	afterTransaction,
	captureContext,
	outsideTransactions,
	sealedTransaction,
	sharedTxStorage
} from '../Utils/async-context'
import { describeError } from '../Utils/describe-error'
import { makeEventBufferWith } from '../Utils/event-buffer'
import { flushEvents } from '../Utils/flush-events'
import { receiverFor, waitForDelivery } from '../Utils/inbound-decryption'
import { LiveMap } from '../Utils/live-map'
import type { ILogger } from '../Utils/logger'
import { parseLoginFailure } from '../Utils/login-failure'
import { makeMutex } from '../Utils/make-mutex'
import { onRollback, watchSessions } from '../Utils/member-pairs'
import { drainNoiseFrames, releaseNoiseSession } from '../Utils/noise-session-cleanup'
import { preKeyAllocation } from '../Utils/pre-key-manager'
import {
	getPreKeyUploadWait,
	makePreKeyDigestCheck,
	MIN_PREKEY_UPLOAD_PAUSE_SECONDS,
	reserveRepairPreKeyIds
} from '../Utils/prekey-digest'
import { makeServerProps } from '../Utils/server-props'
import { readTcTokens } from '../Utils/tc-token-utils'
import {
	areJidsSameUser,
	assertNodeErrorFree,
	type BinaryNode,
	binaryNodeToString,
	encodeBinaryNode,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	S_WHATSAPP_NET
} from '../WABinary'
import { BinaryInfo } from '../WAM/BinaryInfo.js'
import { USyncQuery, USyncUser } from '../WAUSync/'
import { getWatchedAttributes, isEveryNameWatched } from './Client/types'
import { WebSocketClient } from './Client'
import { executeWMexQuery } from './mex.js'
import { hasPausedSince, watchPauses } from './pause-watch'

/** How long the server may send nothing at all after a pause, in seconds in which the process runs */
const SILENT_SECONDS_AFTER_PAUSE = 10

/** How long the login's own request for the media servers may take. Uploads join it, so it must end even without an answer. */
const LOGIN_MEDIA_CONN_TIMEOUT_MS = 10_000

/** How long each step of a login may take. WAWebPassiveModeManager goes on after this time too, even if a task still runs. */
const LOGIN_STEP_TIMEOUT_MS = 60_000

// Pairing restarts the connection, often on a new socket. Only that exact device identity proves
// this is the first login.
const newlyPairedDevices = new WeakSet<proto.IADVSignedDeviceIdentity>()

const abortPendingWaiters = (waiters: LiveMap<(err?: Error) => void, true>, error?: Error) => {
	for (const abort of [...waiters.keys()]) abort(error)
}

/**
 * How long `end()`, `destroy()` and `disconnect()` wait for the close when work calls them that a finished
 * connection-end handler left running. Another end handler can wait for that work, and then neither would ever finish.
 */
const LATE_CALL_WAIT_MS = 10_000

const runHandlers = async (
	handlers: SocketEndHandler[],
	error: Error | undefined,
	logger: ILogger,
	run = (call: () => void | Promise<void>) => call()
) => {
	for (const handler of handlers) {
		try {
			await run(() => handler(error))
		} catch (err) {
			logger.error({ err }, 'error in socket end handler')
		}
	}
}

const reportClose = (
	ev: CoreEventSink,
	logger: ILogger,
	error: Error | undefined,
	initiatedBy?: DisconnectInitiator
) => {
	try {
		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error, date: new Date(), ...(initiatedBy && { initiatedBy }) }
		})
	} catch (err) {
		logger.error({ err }, 'a listener failed on close')
	}
}

/**
 * Connects to WA servers and performs:
 * - simple queries (no retry mechanism, wait for connection establishment)
 * - listen to messages and emit events
 * - query phone connection
 */

export const makeSocket = (config: SocketConfig) => {
	const {
		waWebSocketUrl,
		connectTimeoutMs,
		logger,
		keepAliveIntervalMs,
		browser,
		auth: authState,
		printQRInTerminal,
		defaultQueryTimeoutMs,
		transactionOpts,
		qrTimeout,
		markOnlineOnConnect,
		makeSignalRepository
	} = config

	const publicWAMBuffer = new BinaryInfo()

	let serverTimeOffsetMs = 0

	const uqTagId = generateMdTagPrefix()
	const generateMessageTag = () => `${uqTagId}${epoch++}`

	if (printQRInTerminal) {
		logger.warn(
			{},
			'⚠️ The printQRInTerminal option has been deprecated. You will no longer receive QR codes in the terminal automatically. Please listen to the connection.update event yourself and handle the QR your way. You can remove this message by removing this opttion. This message will be removed in a future version.'
		)
	}

	if (browser[1].toLocaleLowerCase().includes('android')) {
		logger.warn(
			'⚠️ Using the Android browser is experimental and may lead to unexpected behavior. Use at your own risk.'
		)
	}

	const syncDisabled =
		PROCESSABLE_HISTORY_TYPES.map(syncType => config.shouldSyncHistoryMessage({ syncType })).filter(x => x === false)
			.length === PROCESSABLE_HISTORY_TYPES.length
	if (syncDisabled) {
		logger.warn(
			'⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS'
		)
	}

	const url = new URL(waWebSocketUrl)

	if (config.mobile || url.protocol === 'tcp:') {
		throw new Boom('Mobile API is not supported anymore', { statusCode: DisconnectReason.loggedOut })
	}

	// Only the default endpoint should inherit account routing data. Leave custom URLs untouched.
	const route = authState?.creds?.routingInfo
	if (url.href === 'wss://web.whatsapp.com/ws/chat' && Buffer.isBuffer(route) && route.length) {
		url.searchParams.set('ED', route.toString('base64url'))
	}

	/**
	 * `true` (the default): connect now, and destroy the socket when the connection ends.
	 * `false`: the socket owns its connection; see `connect()`, `disconnect()`, `destroy()`.
	 */
	const autoConnect = config.autoConnect !== false
	const reconnectPolicy: ReconnectPolicy | undefined =
		config.reconnect === false
			? undefined
			: typeof config.reconnect === 'function'
				? config.reconnect
				: defaultReconnectPolicy
	if (autoConnect && config.reconnect !== undefined) {
		logger.warn('the reconnect option only applies to sockets created with autoConnect: false; ignoring it')
	}

	const makeConnectionNoise = () => {
		/** ephemeral key pair used to encrypt/decrypt communication. Unique for each connection */
		const keyPair = Curve.generateKeyPair()
		/** WA noise protocol wrapper */
		const handler = makeNoiseHandler({
			keyPair,
			NOISE_HEADER: NOISE_WA_HEADER,
			logger,
			routingInfo: authState?.creds?.routingInfo,
			certificateRoot: config.noiseCertificateRoot
		})
		return { publicKey: keyPair.public, handler }
	}

	const ws = new WebSocketClient(url, config)
	const { emit: ownEmit } = ws

	let { publicKey: ephemeralPublicKey, handler: noise } = makeConnectionNoise()

	/** the noise of the connection while its handshake is running */
	let handshakeNoise: typeof noise | undefined

	/**
	 * send a raw buffer. Not during the handshake: the server takes the next frame for the login, can't read it, and
	 * never answers, so the connection would hang until the keep-alive ends it
	 */
	const sendRawMessage = (data: Uint8Array | Buffer): Promise<void> =>
		handshakeNoise === noise && !noise.isReady
			? Promise.reject(new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
			: sendFrame(data)

	const sendFrame = async (data: Uint8Array | Buffer): Promise<void> => {
		if (!ws.isOpen) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}

		const bytes = noise.encodeFrame(data)
		let timer: NodeJS.Timeout | undefined
		try {
			const written = await new Promise<boolean>((resolve, reject) => {
				if (connectTimeoutMs) {
					timer = setTimeout(() => resolve(false), connectTimeoutMs)
				}

				ws.send(bytes, err => (err ? reject(err) : resolve(true)))
			})
			if (!written) {
				// created after the await, where the stack still names the callers that wait for this write
				throw new Boom('Timed Out', {
					statusCode: DisconnectReason.timedOut,
					data: { stack: new Error('the write did not finish in time').stack }
				})
			}
		} finally {
			clearTimeout(timer)
		}
	}

	/** send a binary node */
	const sendNode = (frame: BinaryNode) => {
		if (logger.level === 'trace') {
			logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' })
		}

		const buff = encodeBinaryNode(frame)
		return sendRawMessage(buff)
	}

	/**
	 * Tracks the message tags currently awaiting a server response. Used to
	 * detect — and warn about — duplicate stanzas the server stutter-sends for
	 * the same tag. A tag is freed in `waitForMessage`'s finally block.
	 */
	const inFlightQueryTags = new LiveMap<string, true>()
	/** callbacks to abort in-flight waiters (`waitForMessage`, `waitForSocketOpen`, `awaitNextMessage`) when a connection ends */
	const pendingWaiterAborts = new LiveMap<(err?: Error) => void, true>()

	/**
	 * Wait for a message with a certain tag to be received.
	 *
	 * Throws a typed `QueryTimeoutError` on timeout, so callers can't mistake it for an empty answer.
	 */
	const waitForMessageInternal = async <T>(
		msgId: string,
		timeoutMs = defaultQueryTimeoutMs,
		signal?: AbortSignal
	): Promise<T> => {
		// a socket with `autoConnect: false` can still connect, so a wait may start before that
		if (destroying) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}

		if (signal?.aborted) {
			throw new Boom('Query Cancelled', { statusCode: DisconnectReason.connectionClosed })
		}

		if (inFlightQueryTags.has(msgId)) {
			// Should not happen under normal use — `query` auto-generates ids
			// — but a caller that hand-rolls a tag could collide. The
			// previous behavior just logged a warning and registered the
			// second listener anyway, meaning the original waiter could see
			// its response stolen by the second registration's stanza
			// handler (or vice versa). Throw instead so the second caller
			// learns immediately and can choose a different tag; callers
			// can branch on `err.output.statusCode === 409`.
			throw new Boom('duplicate in-flight query tag', {
				statusCode: 409,
				data: { msgId }
			})
		}

		inFlightQueryTags.set(msgId, true)

		let onRecv: ((data: T) => void) | undefined
		let onErr: ((err?: Error | number) => void) | undefined
		let onAbort: (() => void) | undefined
		let resolvedOnce = false
		/** set when the connection ended; a lost connection has the same status code as a timeout */
		let connectionError: Error | undefined
		try {
			const result = await promiseTimeout<T>(timeoutMs, (resolve, reject) => {
				onRecv = data => {
					if (resolvedOnce) {
						// Server emitted a second stanza for the same tag.
						// Surface it so operators can investigate; the first
						// response has already been delivered to the caller.
						logger?.warn?.({ msgId }, 'duplicate response for in-flight query tag (later response dropped)')
						return
					}

					resolvedOnce = true
					resolve(data)
				}

				onErr = err => {
					// the `close` event brings only its code
					connectionError ??=
						(typeof err !== 'number' && err) ||
						new Boom('Connection Closed', {
							statusCode: DisconnectReason.connectionClosed
						})
					reject(connectionError)
				}

				onAbort = () => {
					reject(new Boom('Query Cancelled', { statusCode: DisconnectReason.connectionClosed }))
				}

				pendingWaiterAborts.set(onErr, true)
				signal?.addEventListener('abort', onAbort, { once: true })
				ws.on(`TAG:${msgId}`, onRecv)
				ws.on('close', onErr)
				ws.on('error', onErr)
			})
			return result
		} catch (error) {
			if (
				error !== connectionError &&
				error instanceof Boom &&
				error.output?.statusCode === DisconnectReason.timedOut
			) {
				logger?.warn?.({ msgId }, 'timed out waiting for message')
				throw new Boom(`Timed out waiting for response to query ${msgId}`, {
					statusCode: DisconnectReason.timedOut,
					data: { msgId, timeoutMs }
				})
			}

			throw error
		} finally {
			inFlightQueryTags.delete(msgId)
			if (onRecv) ws.off(`TAG:${msgId}`, onRecv)
			if (onErr) {
				pendingWaiterAborts.delete(onErr)
				ws.off('close', onErr)
				ws.off('error', onErr)
			}

			if (onAbort) {
				signal?.removeEventListener('abort', onAbort)
			}
		}
	}

	const waitForMessage = <T>(msgId: string, timeoutMs = defaultQueryTimeoutMs): Promise<T> =>
		waitForMessageInternal<T>(msgId, timeoutMs)

	/** send a query, and wait for its response. auto-generates message ID if not provided */
	const query = async (node: BinaryNode, timeoutMs?: number) => {
		if (!node.attrs.id) {
			node.attrs.id = generateMessageTag()
		}

		const msgId = node.attrs.id
		const controller = new AbortController()
		const wait = waitForMessageInternal<BinaryNode>(msgId, timeoutMs, controller.signal)
		// Attach a handler so a rejection while sendNode is still pending is never unhandled
		wait.catch(() => {})

		let result: BinaryNode
		try {
			const sent = sendNode(node)
			// Release large request stanzas (e.g. 812-key uploads) while waiting for the reply.
			node = undefined as unknown as BinaryNode
			;[result] = await Promise.all([wait, sent])
		} catch (err) {
			controller.abort()
			// the id is free again only once the waiter has cleaned up
			await wait.catch(() => {})
			throw err
		}

		if (result && 'tag' in result) {
			assertNodeErrorFree(result)
		}

		return result
	}

	// --- media_conn machinery ---
	//
	// `mediaHost` is the per-socket CDN hostname WhatsApp returned in the
	// most recent `media_conn` IQ. Lives on the BASE socket so every
	// layer above (chats.ts app-state sync, messages-send.ts uploads,
	// process-message.ts history sync) can route their downloads /
	// uploads through the correct shard for this connection. Pre-Stage-11
	// it lived in messages-send.ts which made it invisible to chats.ts
	// (lower in the layering) — app-state external-blob downloads kept
	// hitting `mmg.whatsapp.net` even when the socket was assigned a
	// different host, producing 400s under `extractSyncdPatches`.
	let mediaConn: Promise<MediaConnInfo> | undefined
	let mediaHost: string = DEF_MEDIA_HOST
	const mediaConnMutex = makeMutex()

	/**
	 * Safely await the cached `mediaConn`. A previously-stored rejected
	 * promise would otherwise rethrow forever and poison every caller;
	 * we catch, clear the slot, and let the caller fall through to a
	 * fresh fetch.
	 */
	const safeAwaitMediaConn = async (): Promise<MediaConnInfo | undefined> => {
		if (!mediaConn) return undefined
		try {
			return await mediaConn
		} catch (err) {
			logger.warn?.({ err }, 'previous media_conn fetch failed, will retry')
			mediaConn = undefined
			return undefined
		}
	}

	const fetchMediaConn = async (forceGet: boolean, timeoutMs?: number): Promise<MediaConnInfo> => {
		const cached = await safeAwaitMediaConn()
		if (cached && !forceGet && new Date().getTime() - cached.fetchDate.getTime() <= cached.ttl * 1000) {
			return cached
		}

		return mediaConnMutex.mutex(async () => {
			// Re-check inside the lock: another caller may have refreshed.
			const after = await safeAwaitMediaConn()
			if (after && !forceGet && new Date().getTime() - after.fetchDate.getTime() <= after.ttl * 1000) {
				return after
			}

			mediaConn = (async () => {
				const result = await query(
					{
						tag: 'iq',
						attrs: {
							type: 'set',
							xmlns: 'w:m',
							to: S_WHATSAPP_NET
						},
						content: [{ tag: 'media_conn', attrs: {} }]
					},
					timeoutMs
				)
				const mediaConnNode = getBinaryNodeChild(result, 'media_conn')!
				const node: MediaConnInfo = {
					hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
						hostname: attrs.hostname!,
						maxContentLengthBytes: +attrs.maxContentLengthBytes!
					})),
					auth: mediaConnNode.attrs.auth!,
					ttl: +mediaConnNode.attrs.ttl!,
					fetchDate: new Date()
				}
				logger.debug('fetched media conn')
				if (node.hosts[0]) {
					mediaHost = node.hosts[0].hostname
				}

				return node
			})()

			return mediaConn
		})
	}

	const refreshMediaConn = (forceGet = false) => fetchMediaConn(forceGet)

	const getMediaHost = () => mediaHost

	// Rotate our signed pre-key on server; on failure, run digest as fallback and rethrow
	const rotateSignedPreKey = async (): Promise<void> => {
		const newId = (creds.signedPreKey.keyId || 0) + 1
		const skey = await signedKeyPair(creds.signedIdentityKey, newId)
		await query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'encrypt' },
			content: [
				{
					tag: 'rotate',
					attrs: {},
					content: [xmppSignedPreKey(skey)]
				}
			]
		})
		// Persist new signed pre-key in creds
		ev.emit('creds.update', { signedPreKey: skey })
	}

	const executeUSyncQuery = async (usyncQuery: USyncQuery) => {
		if (usyncQuery.protocols.length === 0) {
			throw new Boom('USyncQuery must have at least one protocol')
		}

		// todo: validate users, throw WARNING on no valid users
		// variable below has only validated users
		const validUsers = usyncQuery.users

		const userNodes = validUsers.map(user => {
			return {
				tag: 'user',
				attrs: {
					jid: !user.phone ? user.id : undefined
				},
				content: [
					// WAWebUsync puts it before the protocols
					...(user.tcToken ? [{ tag: 'tctoken', attrs: {}, content: user.tcToken }] : []),
					...usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
				]
			} as BinaryNode
		})

		const listNode: BinaryNode = {
			tag: 'list',
			attrs: {},
			content: userNodes
		}

		const queryNode: BinaryNode = {
			tag: 'query',
			attrs: {},
			content: usyncQuery.protocols.map(a => a.getQueryElement())
		}
		const iq = {
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'usync'
			},
			content: [
				{
					tag: 'usync',
					attrs: {
						context: usyncQuery.context,
						mode: usyncQuery.mode,
						sid: generateMessageTag(),
						last: 'true',
						index: '0'
					},
					content: [queryNode, listNode]
				}
			]
		}

		const result = await query(iq)

		const parsed = usyncQuery.parseUSyncQueryResult(result)
		if (parsed?.errors) {
			logger.warn({ errors: parsed.errors, context: usyncQuery.context }, 'server refused part of a USync query')
		}

		return parsed
	}

	// Moving a session needs its own commit before exposing the new alias.
	const moveSessions = async (newPairs: LIDMapping[], confirmDevices = true) => {
		const { lidMapping } = signalRepository
		let moved = false
		const newPns = newPairs.map(({ pn }) => pn)
		// a group can have thousands of members, few of them with a session
		const toMigrate = new Set(
			newPns.length ? ((await signalRepository.pnsWithSession?.(newPns, { confirmDevices })) ?? newPns) : []
		)
		for (const pair of newPairs) {
			const { lid, pn } = pair
			if (!toMigrate.has(pn)) continue
			if (sealedTransaction(keys)) break
			const { migrated } = await signalRepository.migrateSession(pn, lid)
			// Saved right after the move, as the moved session is only found through its pair. An outer
			// transaction would let a concurrent decrypt overwrite the session (see relayMessage).
			if (migrated) {
				moved = true
				await lidMapping.storeLIDPNMappings([{ lid, pn }]).catch(err => {
					// the store after the loop tries this pair again
					logger.warn({ err: describeError(err) }, 'failed to store the LID mapping of a migrated session')
				})
			}

			if (moved && sealedTransaction(keys)) {
				// The move can commit without the pair. Finish it before another move can fail.
				// The old transaction also cannot save the rest of the list, even contacts without sessions.
				await learnLIDMappings([pair])
				if (newPairs.length > 1) await learnLIDMappings(newPairs.filter(other => other !== pair))
				break
			}
		}

		return moved
	}

	const saveAndMove = async (pairs: LIDMapping[]) => {
		const { lidMapping } = signalRepository
		// A two-entry reply can also displace a pair. Resolve it before moving either session.
		const [first, second] = pairs
		const overlapping =
			first && second && areJidsSameUser(first.pn, second.pn) !== areJidsSameUser(first.lid, second.lid)
		if ((pairs.length > 2 || overlapping) && storesMemberPairs(lidMapping)) {
			const fresh =
				makeSignalRepository === makeLibSignalRepository &&
				signalRepository.pnsWithSession === preflight &&
				signalRepository.migrateSession === migrate
			return lidMapping.storeLIDPNMappings(pairs, { moveSessions, fresh })
		}

		// A custom repository may implement neither batching nor a session preflight.
		const known = await lidMapping.getLIDsForPNs(
			pairs.map(({ pn }) => pn),
			{ useUSync: false }
		)
		const lidUsers = new Map(known?.map(({ pn, lid }) => [jidDecode(pn)?.user, jidDecode(lid)?.user]))
		// received messages only migrate the session of a pair that isn't saved yet
		const newPairs = pairs.filter(({ lid, pn }) => lidUsers.get(jidDecode(pn)?.user) !== jidDecode(lid)?.user)
		await moveSessions(newPairs, false)
		await lidMapping.storeLIDPNMappings(pairs)
	}

	/** the numbers with a saved pair whose session still has to move to the LID */
	const unmoved = new Set<string>()

	const savePairsNow = async (pairs: LIDMapping[]) => {
		const changed = await watchSessions(keys, () => saveAndMove(pairs))
		if (!changed.size && !unmoved.size) return
		// A message may have saved a session under a number after the check and before the pair was there. If it is still
		// being saved, the move waits for it. A move that fails is tried again with the next list that has the number.
		const pns = new Set(pairs.map(({ pn }) => pn))
		for (const pn of pns) if (changed.has(jidDecode(pn)?.user ?? '')) unmoved.add(pn)
		const finishMove = async (pn: string): Promise<void> => {
			const lid = await signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false })
			if (lid) await signalRepository.migrateSession(pn, lid)
			// A device read can outlive the transaction. Then look again at what the store has now.
			if (sealedTransaction(keys)) return afterTransaction(keys, finishMove)(pn)
			unmoved.delete(pn)
			onRollback(keys, () => unmoved.add(pn))
		}

		const moves = [...pns].filter(pn => unmoved.has(pn)).map(finishMove)
		// All at once, so one that fails doesn't keep the others from moving. The list waits for all of them, as a
		// transaction around it would lose what is moved after its end.
		for (const move of await Promise.allSettled(moves)) if (move.status === 'rejected') throw move.reason
	}

	// A later list must see the aliases committed by the previous list. Never put
	// session migration inside the mapping transaction.
	let savingPairs: Promise<void> | undefined
	const savePairs = async (pairs: LIDMapping[]) => {
		if (!pairs.length) return
		// A caller already in a transaction may hold a lock an earlier save needs.
		if (keys.isInTransaction()) return savePairsNow(pairs)
		const save = () => savePairsNow(pairs)
		const pending = savingPairs ? savingPairs.then(save, save) : save()
		savingPairs = pending
		try {
			await pending
		} finally {
			if (savingPairs === pending) savingPairs = undefined
		}
	}

	const onWhatsApp = async (...phoneNumber: string[]) => {
		const phoneQuery = new USyncQuery()
		const lidQuery = new USyncQuery()
		let contactEnabled = false
		let lidQueryEnabled = false
		const userJid = (jid: string) => (jid.includes('@') ? jid : `${jid.replace(/\D/g, '')}@s.whatsapp.net`)
		const tokens = serverProps.privacyTokenOnLookup
			? await readTcTokens({ authState: { keys }, signalRepository, serverProps }, phoneNumber.map(userJid), logger)
			: undefined

		for (const jid of phoneNumber) {
			const tcToken = tokens?.get(userJid(jid))
			if (isLidUser(jid) || isHostedLidUser(jid)) {
				if (!lidQueryEnabled) {
					lidQueryEnabled = true
					lidQuery.withLIDProtocol()
				}

				lidQuery.withUser(Object.assign(new USyncUser().withId(jidNormalizedUser(jid)), { tcToken }))
			} else {
				if (!contactEnabled) {
					contactEnabled = true
					phoneQuery.withContactProtocol().withLIDProtocol()
				}

				const phone = `+${jid.replace('+', '').split('@')[0]?.split(':')[0]}`
				phoneQuery.withUser(Object.assign(new USyncUser().withPhone(phone), { tcToken }))
			}
		}

		if (phoneQuery.users.length === 0 && lidQuery.users.length === 0) {
			return [] // return early without forcing an empty query
		}

		const [phoneResults, lidResults] = await Promise.all([
			phoneQuery.users.length > 0 ? executeUSyncQuery(phoneQuery) : undefined,
			lidQuery.users.length > 0
				? executeUSyncQuery(lidQuery).catch(err => {
						if (!phoneQuery.users.length) throw err
						logger.warn({ err: describeError(err) }, 'LID lookup failed, returning only the phone number results')
						return undefined
					})
				: undefined
		])

		if (phoneQuery.users.length > 0 && !phoneResults && lidQuery.users.length === 0) {
			return undefined
		}

		if (lidQuery.users.length > 0 && !lidResults && phoneQuery.users.length === 0) {
			return undefined
		}

		const output: Array<{ jid: string; exists: boolean; lid?: string }> = []
		const mappingsToStore: LIDMapping[] = []

		if (phoneResults) {
			for (const item of phoneResults.list) {
				if (!item.contact) {
					continue
				}

				const isIdLid = Boolean(isLidUser(item.id) || isHostedLidUser(item.id))
				const lid = isIdLid
					? item.id
					: typeof item.lid === 'string' && (isLidUser(item.lid) || isHostedLidUser(item.lid))
						? item.lid
						: undefined
				const pn = isIdLid ? item.pn : item.id

				if (lid && pn && (isPnUser(pn) || isHostedPnUser(pn))) {
					mappingsToStore.push({ lid, pn })
				}

				output.push({
					jid: pn || item.id,
					exists: item.contact as boolean,
					...(lid ? { lid } : {})
				})
			}
		}

		if (lidResults) {
			for (const item of lidResults.list) {
				if (!item.lid && !item.pn) {
					continue
				}

				const lid =
					isLidUser(item.id) || isHostedLidUser(item.id) ? item.id : typeof item.lid === 'string' ? item.lid : undefined
				const replyPn = [item.pn, item.id].find(jid => isPnUser(jid) || isHostedPnUser(jid))
				let pn = replyPn && jidNormalizedUser(replyPn)

				if (lid && pn) {
					mappingsToStore.push({ lid, pn })
				} else if (lid && !pn) {
					// the phone lookup of the same call may have just answered with the pair
					const learnedPn = mappingsToStore.find(mapping => mapping.lid === lid)?.pn
					const storedPn =
						learnedPn ||
						(await signalRepository.lidMapping.getPNForLID(lid).catch(err => {
							logger.warn({ err: describeError(err) }, 'failed to read the phone number of a LID, returning the LID')
							return null
						}))
					if (storedPn) {
						pn = jidNormalizedUser(storedPn)
					}
				}

				output.push({
					jid: pn || item.id,
					exists: true,
					...(lid ? { lid } : {})
				})
			}
		}

		if (mappingsToStore.length > 0) {
			try {
				await learnLIDMappings(mappingsToStore)
			} catch (err) {
				// the lookup itself succeeded, so still return its result
				logger.warn(
					{ err: describeError(err), count: mappingsToStore.length },
					'failed to store LID mappings from onWhatsApp'
				)
			}
		}

		return output
	}

	let lidLookupsPausedUntil = 0
	const pnFromLIDUSync = async (jids: string[]): Promise<LIDMapping[] | undefined> => {
		if (Date.now() < lidLookupsPausedUntil) {
			// WAWebUsyncBackoff waits here, but received and sent messages wait for this lookup
			logger.debug({ until: lidLookupsPausedUntil }, 'server asked to back off, skipping the LID lookup')
			return
		}

		const usyncQuery = new USyncQuery().withLIDProtocol().withContext('background')

		for (const jid of jids) {
			if (isLidUser(jid)) {
				logger?.warn('LID user found in LID fetch call')
				continue
			} else {
				usyncQuery.withUser(new USyncUser().withId(jid))
			}
		}

		if (usyncQuery.users.length === 0) {
			return [] // return early without forcing an empty query
		}

		const results = await executeUSyncQuery(usyncQuery)
		const backoff = results?.errors?.lid?.backoff
		if (backoff) {
			lidLookupsPausedUntil = Math.max(lidLookupsPausedUntil, Date.now() + backoff * 1000)
		}

		if (results) {
			const pairs = results.list.filter(a => !!a.lid).map(({ lid, id }) => ({ pn: id, lid: lid as string }))
			// no answer is not the same as an answer without LIDs
			return pairs.length || !results.errors?.lid ? pairs : undefined
		}
	}

	// This store refuses messages inside its transactions. An event can come from one, and the listener of an app goes on
	// after it is over. With other stores, what a listener changes at once has always been a part of the transaction.
	const ev = authState.keys.lidLayout
		? makeEventBufferWith(logger, run => outsideTransactions(keys, run))
		: makeEventBuffer(logger)

	const { creds } = authState
	const serverProps = makeServerProps(creds)
	// Some stores can tell when another socket or process has opened the account. One may say so at once, while this socket
	// is still being made.
	const ownKeys = authState.keys.claim?.(error => queueMicrotask(() => void end(error))) ?? authState.keys
	// add transaction capability
	const keys = addTransactionCapability(ownKeys, logger, transactionOpts)
	const learnLIDMappings = afterTransaction(keys, savePairs)
	// tells the pairs the store reports as saved from the ones others emit, which still have to be saved
	const savedLidMappings = new WeakSet<LIDMapping>()
	const onLidMappingUpdate = (mapping: LIDMapping) => {
		savedLidMappings.add(mapping)
		ev.emit('lid-mapping.update', mapping)
	}

	const signalRepository = makeSignalRepository({ creds, keys }, logger, pnFromLIDUSync, onLidMappingUpdate)

	const { pnsWithSession: preflight, migrateSession: migrate } = signalRepository

	const storeExternalMapping = async (lid: string, pn: string) => {
		try {
			await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }], { emit: false })
		} catch (err) {
			logger.warn({ err: describeError(err) }, 'Failed to store LID-PN mapping')
		}
	}

	ev.on('lid-mapping.update', mapping => {
		if (savedLidMappings.delete(mapping)) return
		void storeExternalMapping(mapping.lid, mapping.pn)
	})

	let lastDateRecv: number | undefined
	let epoch = 1
	let keepAliveReq: NodeJS.Timeout
	let keepAliveGeneration = 0
	let stopWatchingPauses: (() => void) | undefined
	/** how often data has arrived, whether or not it is decoded yet */
	let arrivals = 0
	let connectionGeneration = 0
	let qrTimer: NodeJS.Timeout
	/** re-renders the pairing QR on screen, set while a QR flow is live on this connection */
	let refreshPairingQR: (() => void) | undefined
	/** true between the offline_preview and the offline end marker of the current connection */
	let offlineCatchUpActive = false
	/** offline stanzas received since the last offline_batch request */
	let offlineStanzasSinceRequest = 0
	let offlineBatchTimer: NodeJS.Timeout | undefined
	/** true once the current connection has ended (or before the first one starts) */
	let closed = !autoConnect
	let status: SocketStatus = 'idle'
	/** set by `disconnect()` / `destroy()`: do not reconnect until `connect()` is called again */
	let stopReconnecting = false
	let reconnectAttempt = 0
	/** when the current connection opened, by `performance.now()`. On some systems that clock stops during sleep */
	let openedAt: number | undefined
	let reconnectTimer: NodeJS.Timeout | undefined
	/** settles the promise `connect()` returned */
	let pendingConnect: { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } | undefined
	/** resolves when the connection that is closing has finished closing */
	let closingPromise: Promise<void> | undefined
	/** set while `closeConnection` runs the connection-end handlers; a new object each time, with the current handler */
	let handlerRun: { current?: object } | undefined
	/** the async context of an end handler, and of all work it leaves running, has the handler's own object under this */
	const endHandlerKey = {}
	/** settles when every close that a connection-end handler asked for is done */
	let handlerClose: Promise<void> | undefined
	/** set once `end()` or `destroy()` starts */
	let destroying = false
	let cancelDeliveryWait: (() => void) | undefined

	/** run when a connection ends; the socket may connect again */
	const connectionEndHandlers: SocketEndHandler[] = []
	/** run once, when the socket is destroyed */
	const socketEndHandlers: SocketEndHandler[] = []
	// the media_conn host belongs to one connection
	connectionEndHandlers.push(() => {
		mediaConn = undefined
	})

	/** log & process any unexpected errors */
	const onUnexpectedError = (err: Error | Boom, msg: string) => {
		logger.error({ err: describeError(err) }, `unexpected error in '${msg}'`)
	}

	/** await the next incoming message */
	const awaitNextMessage = async <T>(sendMsg?: Uint8Array) => {
		if (!ws.isOpen) {
			throw new Boom('Connection Closed', {
				statusCode: DisconnectReason.connectionClosed
			})
		}

		let onOpen: (data: T) => void
		let onClose: (err: Error) => void
		let onAbort: (err?: Error) => void

		const result = promiseTimeout<T>(connectTimeoutMs, (resolve, reject) => {
			onOpen = resolve
			onClose = mapWebSocketError(reject)
			onAbort = err =>
				reject(
					err ||
						new Boom('Connection Closed', {
							statusCode: DisconnectReason.connectionClosed
						})
				)
			pendingWaiterAborts.set(onAbort, true)
			ws.on('frame', onOpen)
			ws.on('close', onClose)
			ws.on('error', onClose)
		}).finally(() => {
			pendingWaiterAborts.delete(onAbort)
			ws.off('frame', onOpen)
			ws.off('close', onClose)
			ws.off('error', onClose)
		})

		if (sendMsg) {
			sendFrame(sendMsg).catch(onClose!)
		}

		return result
	}

	/** connection handshake */
	const validateConnection = async () => {
		const ownNoise = noise
		handshakeNoise = ownNoise
		let helloMsg: proto.IHandshakeMessage = {
			clientHello: { ephemeral: ephemeralPublicKey }
		}
		helloMsg = proto.HandshakeMessage.fromObject(helloMsg)

		logger.info({ browser }, 'connected to WA')

		const init = proto.HandshakeMessage.encode(helloMsg).finish()

		const result = await awaitNextMessage<Uint8Array>(init)
		const handshake = proto.HandshakeMessage.decode(result)

		logger.trace({ handshake }, 'handshake recv from WA')

		const keyEnc = noise.processHandshake(handshake, creds.noiseKey)

		const pendingPairing = creds.pairingCode && !creds.account && !creds.signalIdentities?.length
		let node: proto.IClientPayload
		if (!creds.me || pendingPairing) {
			node = generateRegistrationNode(creds, config)
			logger.info('not logged in, attempting registration...')
		} else {
			node = generateLoginNode(creds.me.id, config)
			logger.info('logging in...')
		}

		const payloadEnc = noise.encrypt(proto.ClientPayload.encode(node).finish())
		await sendFrame(
			proto.HandshakeMessage.encode({
				clientFinish: {
					static: keyEnc,
					payload: payloadEnc
				}
			}).finish()
		)
		await noise.finishInit()
		if (handshakeNoise === ownNoise) handshakeNoise = undefined
	}

	const getAvailablePreKeysOnServer = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				id: generateMessageTag(),
				xmlns: 'encrypt',
				type: 'get',
				to: S_WHATSAPP_NET
			},
			content: [{ tag: 'count', attrs: {} }]
		})
		const countChild = getBinaryNodeChild(result, 'count')!
		return +countChild.attrs.value!
	}

	/** a number that differs for each connection, or `undefined` while there is none */
	const currentConnection = () => (closed || destroying ? undefined : connectionGeneration)

	let preKeyCheckTimer: ReturnType<typeof setTimeout> | undefined

	/**
	 * Each upload without a confirmation leaves a batch in the store. So the uploads that Baileys starts by itself wait
	 * after one, and if this connection lasts that long, it checks the keys again. If the server was only busy, there is
	 * nothing to wait for, but the next try should not follow at once.
	 */
	const checkPreKeysLater = () => {
		// the next login looks at the pause again, and a timer would keep the process alive
		if (currentConnection() === undefined) return

		const wait = getPreKeyUploadWait(creds) || MIN_PREKEY_UPLOAD_PAUSE_SECONDS
		clearTimeout(preKeyCheckTimer)
		preKeyCheckTimer = setTimeout(() => {
			uploadPreKeysToServerIfRequired()
				.then(digestKeyBundle)
				.catch((err: unknown) => logger.warn({ err: describeError(err) }, 'failed to check the pre-keys again'))
		}, wait * 1000)
	}

	/** The upload that runs now. It stops when its connection ends or another upload starts. */
	let preKeyUpload: { connection: number | undefined; promise: Promise<void>; timedOut: boolean } | undefined

	/** the upload that others can wait for, so not one of an earlier connection */
	const joinablePreKeyUpload = () =>
		preKeyUpload?.connection === currentConnection() && !preKeyUpload?.timedOut ? preKeyUpload : undefined

	/**
	 * Generates and uploads a batch of one-time pre-keys to the server.
	 * Keys that were generated earlier but not sent are included, so only the
	 * shortfall up to `count` is generated. Defaults to the WA Web batch
	 * size (`INITIAL_PREKEY_COUNT`, WAWebUploadPreKeysJob UPLOAD_KEYS_COUNT).
	 * Only one upload runs at a time: a call made while one is in flight
	 * waits for it instead of starting another.
	 */
	const uploadPreKeys = async (count = INITIAL_PREKEY_COUNT) => {
		await (joinablePreKeyUpload()?.promise ?? startPreKeyUpload(count))
	}

	/**
	 * Starts an upload, or a repair, which leaves the IDs behind that the server may know with other keys.
	 * A repair is tried again only while its connection and the signed key it sent are current.
	 */
	const startPreKeyUpload = async (count: number, isRepair = false) => {
		if (destroying) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })

		// WAWebHandlePreKeyLow remembers it too: when this upload is interrupted, the next login has to repeat it.
		// Keys that an earlier release left unconfirmed count as uploaded, like in WAWebUploadPreKeysJob.
		if (!creds.pendingPreKeyUpload) {
			ev.emit('creds.update', {
				pendingPreKeyUpload: {},
				firstUnuploadedPreKeyId: creds.nextPreKeyId
			})
		}

		const connection = currentConnection()
		const upload = { connection, promise: Promise.resolve(), timedOut: false }
		preKeyUpload = upload
		const isCurrent = () => preKeyUpload === upload && connection !== undefined && connection === currentConnection()
		// the store can take longer than the connection lasts, and the next login makes its own check
		const assertCurrent = () => {
			if (!isCurrent()) {
				throw new Boom('connection changed or another pre-key upload started', {
					statusCode: DisconnectReason.connectionClosed
				})
			}
		}

		const runOutside = captureContext()
		const reportCreds = (update: Partial<AuthenticationCreds>) => runOutside(() => ev.emit('creds.update', update))
		const makeNode = (onTaken: () => void) =>
			keys.transaction(
				preKeyAllocation(
					{
						assertNeeded: assertCurrent,
						onTaken: () => {
							onTaken()
							// the other socket uploads the keys at these IDs
							reportCreds({ firstUnuploadedPreKeyId: creds.nextPreKeyId })
						}
					},
					async () => {
						logger.debug({ requestedCount: count }, 'generating pre-keys with requested count')
						// In this transaction, so no other allocation can put `nextPreKeyId` back. The node is made from the live
						// `creds`, as the signed key can change while the keys are made.
						assertCurrent()
						if (isRepair) {
							const { nextPreKeyId, firstUnuploadedPreKeyId: first } = creds
							const waiting = nextPreKeyId - first >= count ? await getPreKeys(keys, first, first + count) : {}
							assertCurrent()
							// a batch with a missing key can't be sent again, so the repair starts at a random ID like the others
							const firstUnuploadedPreKeyId = Object.keys(waiting).length === count ? first : nextPreKeyId
							reportCreds(reserveRepairPreKeyIds({ ...creds, firstUnuploadedPreKeyId }, count))
						}

						const generated = await getNextPreKeysNode({ creds, keys }, count)
						assertCurrent()
						// right away, so another allocation never gets the same IDs
						reportCreds(generated.allocUpdate)
						return generated
					}
				),
				creds?.me?.id || 'upload-pre-keys'
			)

		const makeAndSend = async () => {
			for (let retryCount = 0; ; retryCount++) {
				assertCurrent()
				let isTaken = false
				let prepared: Awaited<ReturnType<typeof makeNode>> | undefined
				try {
					prepared = await makeNode(() => {
						isTaken = true
					})
				} catch (err) {
					if (!isTaken || retryCount >= 3 || upload.timedOut) throw err
					continue
				}

				// the next login makes its own check
				if (!ws.isOpen) {
					throw new Boom('socket closed mid-upload, deferring to reconnect', {
						statusCode: DisconnectReason.connectionClosed
					})
				}

				assertCurrent()
				logger.info({ count, retryCount }, 'uploading pre-keys')
				// the signed key can have changed since the node was made, while the keys were saved
				const { signedPreKey, firstUnuploadedPreKeyId, pendingPreKeyUpload } = creds
				const isSentKeyCurrent = () => isCurrent() && creds.signedPreKey === signedPreKey
				// WAWebUploadPreKeysJob counts the keys as uploaded before it sends them too, so without an answer the next
				// upload makes new ones. A retry receipt can have moved the ID further in the meantime.
				const sentAt = unixTimestampSeconds()
				const sentUpdate = {
					firstUnuploadedPreKeyId: Math.max(firstUnuploadedPreKeyId, prepared.commitUpdate.firstUnuploadedPreKeyId!),
					pendingPreKeyUpload: { since: (pendingPreKeyUpload && pendingPreKeyUpload.since) || sentAt, sentAt }
				}
				ev.emit('creds.update', sentUpdate)
				try {
					const uploadPending = query({
						...prepared.node,
						content: (prepared.node.content as BinaryNode[]).map(child =>
							child.tag === 'skey' ? xmppSignedPreKey(signedPreKey) : child
						)
					})
					prepared = undefined
					await uploadPending
					logger.info({ count }, 'uploaded pre-keys successfully')
					// a newer upload is still waiting for its own confirmation
					if (preKeyUpload === upload) {
						clearTimeout(preKeyCheckTimer)
						ev.emit('creds.update', {
							pendingPreKeyUpload: false,
							// a repair is done only if the server confirmed the keys that are current now
							...(isRepair && isSentKeyCurrent() && { lastPreKeyRepairTimestamp: unixTimestampSeconds() })
						})
					}

					return
				} catch (uploadError) {
					logger.error({ uploadError: (uploadError as Error).toString(), count }, 'Failed to upload pre-keys to server')
					// the server was too busy to look at the keys, so they stay for the next try; after any other failure they don't
					const code: unknown = (uploadError as Boom).data
					if ((code !== 429 && code !== 503) || !isCurrent()) throw uploadError
					if (creds.firstUnuploadedPreKeyId === sentUpdate.firstUnuploadedPreKeyId) {
						ev.emit('creds.update', {
							firstUnuploadedPreKeyId,
							pendingPreKeyUpload: pendingPreKeyUpload && { ...pendingPreKeyUpload }
						})
					}

					if (retryCount >= 3 || upload.timedOut) throw uploadError
					const backoffDelay = 1000 * Math.pow(2, retryCount)
					logger.info(`Retrying pre-key upload in ${backoffDelay}ms`)
					await new Promise<void>(resolve => {
						const finish = () => {
							clearTimeout(timer)
							pendingWaiterAborts.delete(finish)
							resolve()
						}

						const timer = setTimeout(finish, backoffDelay)
						pendingWaiterAborts.set(finish, true)
					})
					// a repair of an earlier signed key would send an old bundle
					if (upload.timedOut || (isRepair && !isSentKeyCurrent())) throw uploadError
				}
			}
		}

		// Add timeout protection. It ends the wait and the retries, but when the store is slow, the keys are still sent
		// once it is done.
		let uploadTimer: ReturnType<typeof setTimeout> | undefined
		const work = makeAndSend()
			.catch((err: unknown) => {
				if (isCurrent()) checkPreKeysLater()
				throw err
			})
			.finally(() => {
				// the timer shares this scope, so while it runs it keeps all the keys in memory
				clearTimeout(uploadTimer)
				if (preKeyUpload === upload) preKeyUpload = undefined
			})
		const timeout = new Promise<void>((_, reject) => {
			uploadTimer = setTimeout(() => {
				upload.timedOut = true
				reject(new Boom('Pre-key upload timeout', { statusCode: 408 }))
			}, UPLOAD_TIMEOUT)
		})
		upload.promise = Promise.race([work, timeout])
		await upload.promise
	}

	/** uploads a batch of its own: one that is already on its way was made before the mismatch was known */
	const repairPreKeys = async (isStillNeeded: () => boolean) => {
		for (let running; (running = joinablePreKeyUpload()); ) await running.promise.catch(() => {})
		if (!isStillNeeded()) return
		if (getPreKeyUploadWait(creds)) checkPreKeysLater()
		else await startPreKeyUpload(INITIAL_PREKEY_COUNT, true)
	}

	// Compares the keys the server holds for this device with ours, and uploads new ones when they differ
	const digestKeyBundle = makePreKeyDigestCheck({
		creds,
		saveCreds: update => ev.emit('creds.update', update),
		keys,
		logger,
		query,
		repairPreKeys,
		getConnection: currentConnection
	})

	const verifyCurrentPreKeyExists = async () => {
		const currentPreKeyId = creds.nextPreKeyId - 1
		if (currentPreKeyId <= 0) {
			return { exists: false, currentPreKeyId: 0 }
		}

		const preKeys = await keys.get('pre-key', [currentPreKeyId.toString()])
		const exists = !!preKeys[currentPreKeyId.toString()]

		return { exists, currentPreKeyId }
	}

	const uploadPreKeysToServerIfRequired = async () => {
		const generation = connectionGeneration
		// even if there are enough keys now: a request of the server is ignored during the pause
		if (getPreKeyUploadWait(creds)) checkPreKeysLater()
		try {
			// WAWebRegisterPassiveTasks uploads directly when the new device has no keys on the server.
			const firstUpload =
				creds.account &&
				newlyPairedDevices.delete(creds.account) &&
				creds.nextPreKeyId === 1 &&
				creds.firstUnuploadedPreKeyId === 1 &&
				creds.pendingPreKeyUpload === undefined
			const preKeyCount = firstUpload ? 0 : await getAvailablePreKeysOnServer()
			// A low count already requires a full upload. Only consult the latest local key
			// when its absence could change that decision.
			const lowServerCount = preKeyCount <= MIN_PREKEY_COUNT
			// The server can ask for keys while it has more than that, so an upload it didn't confirm is repeated once it has
			// less than half a batch. If it has more, only the confirmation got lost.
			const isUploadMissing = creds.pendingPreKeyUpload && preKeyCount < INITIAL_PREKEY_COUNT / 2
			if (!lowServerCount && !isUploadMissing) {
				const { exists, currentPreKeyId } = await verifyCurrentPreKeyExists()
				if (exists || currentPreKeyId === 0) {
					logger.info({ preKeyCount, currentPreKeyId }, 'pre-key validation passed')
					return
				}

				logger.info({ currentPreKeyId }, 'current pre-key missing from storage')
			}

			if (generation !== connectionGeneration) return
			if (getPreKeyUploadWait(creds)) {
				logger.info({ preKeyCount }, 'the last pre-key upload got no confirmation, waiting before the next one')
				return
			}

			logger.info({ preKeyCount }, 'uploading pre-keys after login check')
			await uploadPreKeys(INITIAL_PREKEY_COUNT)
		} catch (error) {
			logger.error({ error: describeError(error) }, 'Failed to check/upload pre-keys during initialization')
			// Don't throw - allow connection to continue even if pre-key check fails
		}
	}

	const logListenerError = (err: unknown, event: string | symbol) => {
		logger.error({ err: describeError(err), event: String(event) }, 'error in handling received frame')
	}

	ws.onListenerError = logListenerError

	/**
	 * Emits one event for a frame. A listener that throws is logged, so it can't stop
	 * the frame from reaching the other events, or take down the process.
	 * Rejections from async listeners are logged through ws.onListenerError.
	 */
	const emitFrameEvent = (event: string, frame: Uint8Array | BinaryNode) => {
		try {
			return ws.emit(event, frame)
		} catch (err) {
			logListenerError(err, event)
			return true
		}
	}

	const handleFrame = (frame: Uint8Array | BinaryNode) => {
		// reset ping timeout
		lastDateRecv = Date.now()

		if (!(frame instanceof Uint8Array)) {
			noteOfflineStanza(frame)
		}

		let anyTriggered = false

		anyTriggered = emitFrameEvent('frame', frame)
		// if it's a binary node
		if (!(frame instanceof Uint8Array)) {
			const msgId = frame.attrs.id

			if (logger.level === 'trace') {
				logger.trace({ xml: binaryNodeToString(frame), msg: 'recv xml' })
			}

			/* Check if this is a response to a message we sent */
			anyTriggered = emitFrameEvent(`${DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered
			/* Check if this is a response to a message we are expecting */
			const l0 = frame.tag
			const l1 = frame.attrs || {}
			const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : ''

			// Most attributes interest no listener, and making three names for each costs more than all the rest here.
			// A bot that replaced `ws.emit` may look for any name there, or hold frames back, so it still gets every one.
			let watched = ws.emit === ownEmit ? getWatchedAttributes(l0) : undefined
			for (const key of watched?.size === 0 ? [] : Object.keys(l1)) {
				// with one of these in it, a listener's name doesn't tell where the attribute ends
				if (watched && !watched.has(key) && !key.includes(':') && !key.includes(',')) continue
				anyTriggered = emitFrameEvent(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered
				anyTriggered = emitFrameEvent(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered
				anyTriggered = emitFrameEvent(`${DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered
				// one of these listeners can have replaced `ws.emit`, or added one too many to remember
				if (ws.emit !== ownEmit || isEveryNameWatched) watched = undefined
			}

			if (!watched || watched.has('')) {
				anyTriggered = emitFrameEvent(`${DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered
			}

			anyTriggered = emitFrameEvent(`${DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered

			if (!anyTriggered && logger.level === 'debug') {
				logger.debug({ unhandled: true, msgId, fromMe: false, frame }, 'communication recv')
			}
		}
	}

	const onMessageReceived = async (data: Buffer) => {
		arrivals++
		const generation = connectionGeneration
		try {
			await noise.decodeFrame(data, frame => {
				// A listener that throws on one malformed stanza must not take down the process
				// (this promise has no other handler) or drop the other frames in this chunk.
				try {
					handleFrame(frame)
				} catch (err) {
					logger.error(
						{ err, tag: frame instanceof Uint8Array ? undefined : frame.tag },
						'error in handling received frame'
					)
				}
			})
		} catch (err: any) {
			// the encrypted stream can't be read past this point
			logger.error({ err }, 'error in decoding frame')
			// the frame can be from a connection that has ended meanwhile, which says nothing about the current one
			if (generation === connectionGeneration) void onConnectionEnd(err, 'transport')
		}
	}

	/** These events were already acked, so the server won't send them again on the next connection */
	const releaseBufferedEvents = () => {
		didStartBuffer = false
		try {
			ev.flush()
		} catch (err) {
			// a listener threw; the close still has to be reported
			logger.error({ err }, 'error in releasing buffered events')
		}
	}

	const settleConnect = (error?: Error) => {
		const pending = pendingConnect
		pendingConnect = undefined
		if (!pending) return
		if (error) pending.reject(error)
		else pending.resolve()
	}

	/** Starts a new connection: fresh noise keys, a new WebSocket, `connecting` emitted on the next tick. */
	const startConnection = () => {
		if (!closed && status !== 'idle') {
			return
		}

		if (status !== 'idle') {
			// every connection after the first needs its own handshake keys
			;({ publicKey: ephemeralPublicKey, handler: noise } = makeConnectionNoise())
		}

		closed = false
		reportedOfflineEnd = false
		status = 'connecting'
		lastDateRecv = undefined
		openedAt = undefined
		const generation = ++connectionGeneration
		// not when the last connection ended: its remaining downloads still use its host
		mediaHost = DEF_MEDIA_HOST
		const openTransport = () => {
			ws.connect()
			process.nextTick(() => {
				if (closed || generation !== connectionGeneration) return
				if (creds.me?.id) {
					// start buffering important events
					// if we're logged in
					ev.buffer()
					didStartBuffer = true
				}

				try {
					ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined })
				} catch (error) {
					logger.error({ error: describeError(error) }, 'a listener failed on connecting update')
				}
			})
		}

		cancelDeliveryWait = waitForDelivery(creds, ev, () => {
			cancelDeliveryWait = undefined
			if (currentConnection() !== generation) return
			try {
				openTransport()
			} catch (err) {
				void onConnectionEnd(err as Error, 'transport')
			}
		})
		if (!cancelDeliveryWait) openTransport()
	}

	/**
	 * Closes the current connection but keeps the socket: listeners, caches and
	 * the event emitter stay, and `connect()` can start a new connection.
	 * Returns false if no connection was open.
	 */
	const closeConnection = async (error: Error | undefined, initiatedBy: DisconnectInitiator) => {
		if (closed) {
			logger.trace({ trace: error?.stack }, 'connection already closed')
			return false
		}

		const closingNoise = noise
		closed = true
		cancelDeliveryWait?.()
		cancelDeliveryWait = undefined
		status = 'closing'
		logger.info({ trace: error?.stack, initiatedBy }, error ? 'connection errored' : 'connection closed')

		let finishClosing!: () => void
		closingPromise = new Promise<void>(resolve => (finishClosing = resolve))
		try {
			connectionGeneration += 1
			stopKeepAlive()
			clearTimeout(qrTimer)
			clearTimeout(preKeyCheckTimer)
			// the QR on screen belonged to this connection; the next one gets its own from pair-device
			refreshPairingQR = undefined
			stopOfflineCatchUp()
			abortPendingWaiters(pendingWaiterAborts, error)

			try {
				await ws.close()
			} catch {}

			await drainNoiseFrames(closingNoise)
			const run: { current?: object } = (handlerRun = {})
			await runHandlers(connectionEndHandlers, error, logger, call => {
				run.current = {}
				return sharedTxStorage.run(new Map(sharedTxStorage.getStore()).set(endHandlerKey, run.current), call)
			})
			handlerRun = undefined
			const pending = destroying && receiverFor(creds, ev)?.finish()
			if (pending) await pending

			releaseBufferedEvents()
			// If ws.close() failed, a close listener can still send. Destruction also has socket end handlers.
			const writable = ws.isOpen
			if (!destroying && !writable) await releaseNoiseSession(closingNoise)
			status = 'closed'
			reportClose(ev, logger, error, initiatedBy)
			if (!destroying && writable) await releaseNoiseSession(closingNoise)
		} finally {
			closingPromise = undefined
			finishClosing()
		}

		return true
	}

	/** Decides whether to reconnect after a connection ended by itself, and schedules it. */
	const afterConnectionEnded = (
		error: Error | undefined,
		initiatedBy: DisconnectInitiator,
		openForMs: number | undefined
	) => {
		if (!closed || destroying) {
			// connect() already started a new connection, or the socket is being destroyed
			return
		}

		const statusCode = (error as Boom | undefined)?.output?.statusCode
		let delay: number | false = false
		if (!stopReconnecting && reconnectPolicy) {
			try {
				delay = reconnectPolicy({
					error,
					statusCode,
					initiatedBy,
					attempt: reconnectAttempt + 1,
					isLoggedIn: !!authState.creds.me?.id,
					openForMs
				})
			} catch (err) {
				logger.error({ err }, 'reconnect policy threw; not reconnecting')
			}
		}

		// the policy can call connect(), disconnect() or destroy() itself
		if (!closed) return
		if (delay === false || stopReconnecting || status === 'destroyed') {
			reconnectAttempt = 0
			settleConnect(error ?? new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
			return
		}

		reconnectAttempt += 1
		status = 'reconnecting'
		logger.info({ attempt: reconnectAttempt, delayMs: delay, statusCode }, 'reconnecting')
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined
			if (status === 'reconnecting' && !stopReconnecting) {
				startConnection()
			}
		}, delay)
	}

	/**
	 * Called whenever the server, the network or a local failure ends the connection.
	 * With `autoConnect` (the default) this destroys the socket, as in every release so far.
	 */
	const onConnectionEnd = async (error: Error | undefined, initiatedBy: DisconnectInitiator) => {
		if (autoConnect) {
			return end(error)
		}

		// before the close, which can wait for messages that are still being handled
		const openForMs = openedAt === undefined ? undefined : performance.now() - openedAt
		if (await closeConnection(error, initiatedBy)) {
			afterConnectionEnded(error, initiatedBy, openForMs)
		}
	}

	const cancelReconnect = () => {
		stopReconnecting = true
		if (reconnectTimer) {
			clearTimeout(reconnectTimer)
			reconnectTimer = undefined
		}

		if (status === 'reconnecting') {
			status = 'closed'
		}
	}

	/**
	 * Connects to WhatsApp. Resolves once the connection is open (logged in), and
	 * rejects with the error that closed it if it closes first and no reconnect follows.
	 * Calling it while connecting or open returns the same promise or resolves at once.
	 */
	const connect = async (): Promise<void> => {
		if (destroying) {
			throw new Boom('The socket was destroyed', { statusCode: DisconnectReason.connectionClosed })
		}

		stopReconnecting = false
		if (status === 'open') {
			return
		}

		if (!pendingConnect) {
			let resolve!: () => void
			let reject!: (err: Error) => void
			const promise = new Promise<void>((res, rej) => {
				resolve = res
				reject = rej
			})
			pendingConnect = { promise, resolve, reject }
		}

		const { promise } = pendingConnect
		if (status === 'connecting') {
			return promise
		}

		if (closingPromise) {
			await closingPromise
			if (destroying || stopReconnecting) return promise
		}

		if (reconnectTimer) {
			clearTimeout(reconnectTimer)
			reconnectTimer = undefined
		}

		reconnectAttempt = 0
		startConnection()
		return promise
	}

	/**
	 * Closes the connection and keeps the socket for a later `connect()`.
	 * No reconnect happens until `connect()` is called again.
	 */
	const disconnect = async (error?: Error) => {
		cancelReconnect()
		if (destroying) {
			return
		}

		const reason = error ?? new Boom('Disconnected', { statusCode: DisconnectReason.connectionClosed })
		// also those that wait for a connection to come, which `closeConnection` doesn't end
		abortPendingWaiters(pendingWaiterAborts, reason)
		const didClose = await closeConnection(reason, 'local')
		if (!didClose && closingPromise) await closingPromise
		settleConnect(reason)
		if (didClose) await handlerClose
	}

	/**
	 * Releases the socket for good: closes the connection, caches and listeners. It cannot connect again.
	 * A second call only waits for messages whose keys are being saved, because end handlers may await it.
	 */
	const destroy = async (error?: Error) => {
		if (destroying) return receiverFor(creds, ev)?.saving

		destroying = true
		receiverFor(creds, ev)?.beginDestroy(releaseBufferedEvents)
		cancelReconnect()
		const reason = error ?? new Boom('Socket destroyed', { statusCode: DisconnectReason.connectionClosed })
		abortPendingWaiters(pendingWaiterAborts, reason)
		if (!(await closeConnection(reason, 'local')) && closingPromise) {
			await closingPromise
		}

		// A previously disconnected socket has no connection left to close.
		const pending = receiverFor(creds, ev)?.finish()
		if (pending) await pending
		status = 'destroyed'
		settleConnect(reason)
		ws.removeAllListeners('close')
		ws.removeAllListeners('open')
		ws.removeAllListeners('message')
		signalRepository.close?.()
		await runHandlers(socketEndHandlers, reason, logger)
		socketEndHandlers.length = 0
		connectionEndHandlers.length = 0
		await releaseNoiseSession(noise)
		ev.removeAllListeners('connection.update')
		ev.destroy()
	}

	/**
	 * Ends the connection and destroys the socket, exactly as in earlier releases.
	 * Prefer `disconnect()` to keep the socket, or `destroy()` to release it.
	 */
	const end = async (error: Error | undefined) => {
		if (destroying) {
			logger.trace({ trace: error?.stack }, 'connection already closed')
			return receiverFor(creds, ev)?.saving
		}

		destroying = true
		receiverFor(creds, ev)?.beginDestroy(releaseBufferedEvents)
		if (closingPromise) {
			// a disconnect() is finishing; let it emit its close first
			await closingPromise
		}

		const hadConnection = !closed
		closed = true
		cancelDeliveryWait?.()
		cancelDeliveryWait = undefined
		cancelReconnect()
		status = 'closing'
		logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed')

		connectionGeneration += 1
		stopKeepAlive()
		clearTimeout(qrTimer)
		clearTimeout(preKeyCheckTimer)
		refreshPairingQR = undefined
		stopOfflineCatchUp()
		abortPendingWaiters(pendingWaiterAborts, error)

		ws.removeAllListeners('close')
		ws.removeAllListeners('open')
		ws.removeAllListeners('message')

		signalRepository.close?.()

		if (!ws.isClosed && !ws.isClosing) {
			try {
				await ws.close()
			} catch {}
		}

		if (hadConnection) {
			await drainNoiseFrames(noise)
			await runHandlers(connectionEndHandlers, error, logger)
		}

		const pending = receiverFor(creds, ev)?.finish()
		if (pending) await pending
		await runHandlers(socketEndHandlers, error, logger)
		socketEndHandlers.length = 0
		connectionEndHandlers.length = 0

		releaseBufferedEvents()
		const writable = ws.isOpen
		if (!writable) await releaseNoiseSession(noise)
		status = 'destroyed'
		settleConnect(error ?? new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))

		if (hadConnection) reportClose(ev, logger, error)
		if (writable) await releaseNoiseSession(noise)

		ev.removeAllListeners('connection.update')
		ev.destroy()
	}

	/**
	 * The close waits for its connection-end handlers, so a call from one of them can't wait for the close.
	 * There, `end()` and `destroy()` wait only for messages that are still being processed, and `disconnect()` returns
	 * right away. Work that a finished handler left running, like a timer, waits for the close: see `LATE_CALL_WAIT_MS`.
	 */
	const callableFromHandler =
		(close: (error: Error | undefined) => Promise<void>) =>
		(error?: Error): Promise<void> => {
			const closing = close(error)
			const handler = sharedTxStorage.getStore()?.get(endHandlerKey)
			if (!handler) return closing
			const closed = closing.catch(err => onUnexpectedError(err, 'closing from a connection end handler'))
			if (handlerRun) {
				const earlier = handlerClose
				handlerClose = closed.then(() => earlier)
			}

			if (handler === handlerRun?.current) return Promise.resolve(receiverFor(creds, ev)?.saving)

			return new Promise(resolve => {
				const timer = setTimeout(resolve, LATE_CALL_WAIT_MS)
				void closed.then(() => {
					clearTimeout(timer)
					resolve()
				})
			})
		}

	const waitForSocketOpen = async () => {
		if (ws.isOpen) {
			return
		}

		if ((ws.isClosed || ws.isClosing) && !cancelDeliveryWait) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}

		let onOpen: () => void
		let onClose: (err: Error) => void
		let onAbort: (err?: Error) => void
		await new Promise((resolve, reject) => {
			onOpen = () => resolve(undefined)
			onClose = mapWebSocketError(reject)
			onAbort = err =>
				reject(
					err ||
						new Boom('Connection Closed', {
							statusCode: DisconnectReason.connectionClosed
						})
				)
			pendingWaiterAborts.set(onAbort, true)
			ws.on('open', onOpen)
			ws.on('close', onClose)
			ws.on('error', onClose)
		}).finally(() => {
			pendingWaiterAborts.delete(onAbort)
			ws.off('open', onOpen)
			ws.off('close', onClose)
			ws.off('error', onClose)
		})
	}

	const stopKeepAlive = () => {
		keepAliveGeneration += 1
		clearInterval(keepAliveReq)
		stopWatchingPauses?.()
		stopWatchingPauses = undefined
	}

	const endLostConnection = () =>
		void onConnectionEnd(new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost }), 'transport')

	/** Any reply shows the connection works, even an error one, so this doesn't use query() */
	const sendPing = (timeoutMs: number, signal?: AbortSignal) => {
		const id = generateMessageTag()
		const answer = waitForMessageInternal(id, timeoutMs, signal)
		const send = async () =>
			sendNode({
				tag: 'iq',
				attrs: { id, to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' },
				content: [{ tag: 'ping', attrs: {} }]
			})
		return { answer, written: send() }
	}

	const isTimeout = (err: unknown) => err instanceof Boom && err.output.statusCode === DisconnectReason.timedOut

	/**
	 * Timers run before what arrived in a pause is read, so a connection can look lost after one although it works. This
	 * reads that first, and then ends the connection only if the server doesn't react to a new ping
	 */
	const checkAfterPause = () => {
		clearInterval(keepAliveReq)
		const generation = ++keepAliveGeneration
		const isCurrent = () => generation === keepAliveGeneration && !closed
		// all sockets of a process can get here at once
		keepAliveReq = setTimeout(() => {
			const arrivalsBefore = arrivals
			let seconds = 0
			const isLost = () => {
				const isSilent = arrivals === arrivalsBefore
				return seconds >= SILENT_SECONDS_AFTER_PAUSE + (isSilent ? 0 : keepAliveIntervalMs / 1_000)
			}

			// counts runs, not time: a further pause is one run however long it is
			keepAliveReq = setInterval(() => {
				seconds++
				if (!isLost()) return
				// what arrived since the last run is read before this decides
				setImmediate(() =>
					setTimeout(() => {
						if (isCurrent() && isLost()) endLostConnection()
					}, 1)
				)
			}, 1_000)
			const { answer, written } = sendPing(0)
			answer.then(
				() => {
					if (isCurrent()) startKeepAliveRequest()
				},
				() => {}
			)
			written.catch(err => {
				if (!isTimeout(err) && isCurrent()) endLostConnection()
			})
		}, Math.random() * 1_000)
	}

	const startKeepAliveRequest = () => {
		clearInterval(keepAliveReq)
		const generation = ++keepAliveGeneration
		stopWatchingPauses ??= watchPauses()
		keepAliveReq = setInterval(() => {
			if (!lastDateRecv) {
				lastDateRecv = Date.now()
			}

			const diff = Date.now() - lastDateRecv
			/*
				check if it's been a suspicious amount of time since the server responded with our last seen
				it could be that the network is down
			*/
			if (diff > keepAliveIntervalMs + 5000) {
				if (hasPausedSince(lastDateRecv)) checkAfterPause()
				else endLostConnection()
			} else if (ws.isOpen) {
				// if its all good, send a keep alive request
				const sentAt = Date.now()
				const controller = new AbortController()
				const { answer, written } = sendPing(keepAliveIntervalMs + 5000, controller.signal)
				Promise.all([answer, written]).catch(err => {
					controller.abort()
					if (generation !== keepAliveGeneration || closed) return
					if (isTimeout(err) && hasPausedSince(sentAt)) return checkAfterPause()
					logger.error({ trace: err.stack }, 'error in sending keep alive')
					endLostConnection()
				})
			} else {
				logger.warn('keep alive called when WS not open')
			}
		}, keepAliveIntervalMs)
	}

	/** a caller can turn the time limit of requests off, but a login must go on without an answer */
	const atMost = (ms: number) => Math.min(defaultQueryTimeoutMs || Infinity, ms)

	/** i have no idea why this exists. pls enlighten me */
	const sendPassiveIq = (tag: 'passive' | 'active') =>
		query(
			{
				tag: 'iq',
				attrs: {
					to: S_WHATSAPP_NET,
					xmlns: 'passive',
					type: 'set'
				},
				content: [{ tag, attrs: {} }]
			},
			atMost(LOGIN_STEP_TIMEOUT_MS)
		)

	/** logout & invalidate connection */
	const logout = async (msg?: string) => {
		const jid = authState.creds.me?.id
		if (jid) {
			await sendNode({
				tag: 'iq',
				attrs: {
					to: S_WHATSAPP_NET,
					type: 'set',
					id: generateMessageTag(),
					xmlns: 'md'
				},
				content: [
					{
						tag: 'remove-companion-device',
						attrs: {
							jid,
							reason: 'user_initiated'
						}
					}
				]
			})
		}

		void onConnectionEnd(new Boom(msg || 'Intentional Logout', { statusCode: DisconnectReason.loggedOut }), 'local')
	}

	const requestPairingCode = async (phoneNumber: string, customPairingCode?: string): Promise<string> => {
		const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5))

		if (customPairingCode && customPairingCode?.length !== 8) {
			throw new Error('Custom pairing code must be exactly 8 chars')
		}

		const previous = { me: authState.creds.me, pairingCode: authState.creds.pairingCode }
		const me = {
			id: jidEncode(phoneNumber, 's.whatsapp.net'),
			name: '~'
		}
		authState.creds.pairingCode = pairingCode
		authState.creds.me = me
		ev.emit('creds.update', authState.creds)
		// companion_hello is an RPC in WA Web (WASmaxMdCompanionHelloRPC): wait for the reply,
		// so a refused request (bad-request, rate-overlimit, ...) rejects instead of returning a code that can never link
		try {
			await sendCompanionHello(me.id, pairingCode)
		} catch (error) {
			// without this, the next connection would see creds.me and log in with credentials that were never registered.
			// Leave the creds alone if a later call has replaced them.
			if (authState.creds.pairingCode === pairingCode && authState.creds.me === me) {
				authState.creds.pairingCode = previous.pairingCode
				authState.creds.me = previous.me
				ev.emit('creds.update', authState.creds)
			}

			throw error
		}

		return pairingCode
	}

	const sendCompanionHello = async (jid: string, pairingCode: string) => {
		const platform = getPairingCodePlatform(browser)
		return query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				id: generateMessageTag(),
				xmlns: 'md'
			},
			content: [
				{
					tag: 'link_code_companion_reg',
					attrs: {
						jid,
						stage: 'companion_hello',

						should_show_push_notification: 'true'
					},
					content: [
						{
							tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
							attrs: {},
							content: await generatePairingKey(pairingCode)
						},
						{
							tag: 'companion_server_auth_key_pub',
							attrs: {},
							content: authState.creds.noiseKey.public
						},
						{
							tag: 'companion_platform_id',
							attrs: {},
							content: platform.id
						},
						{
							tag: 'companion_platform_display',
							attrs: {},
							content: platform.display
						},
						{
							tag: 'link_code_pairing_nonce',
							attrs: {},
							content: Buffer.alloc(1)
						}
					]
				}
			]
		})
	}

	async function generatePairingKey(pairingCode: string) {
		const salt = randomBytes(32)
		const randomIv = randomBytes(16)
		const key = await derivePairingCodeKey(pairingCode, salt)
		const ciphered = aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv)
		return Buffer.concat([salt, randomIv, ciphered])
	}

	const sendWAMBuffer = (wamBuffer: Buffer) => {
		return query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				id: generateMessageTag(),
				xmlns: 'w:stats'
			},
			content: [
				{
					tag: 'add',
					attrs: { t: Math.round(Date.now() / 1000) + '' },
					content: wamBuffer
				}
			]
		})
	}

	ws.on('message', onMessageReceived)

	ws.on('open', async () => {
		const generation = connectionGeneration
		try {
			await validateConnection()
			// the connection can end while the login still finishes, and a new one can take its place
			if (generation === connectionGeneration && !closed) startKeepAliveRequest()
		} catch (err: any) {
			logger.error({ err }, 'error in validating connection')
			if (generation === connectionGeneration && !closed) {
				void onConnectionEnd(err, 'transport')
			}
		}
	})
	ws.on(
		'error',
		mapWebSocketError(err => void onConnectionEnd(err, 'transport'))
	)
	ws.on(
		'close',
		(code: number, reason?: Buffer) =>
			void onConnectionEnd(
				new Boom('Connection Terminated', {
					statusCode: DisconnectReason.connectionClosed,
					data: { wsCode: code, wsReason: reason?.toString() || undefined }
				}),
				'transport'
			)
	)
	// the server terminated the connection
	ws.on(
		'CB:xmlstreamend',
		() =>
			void onConnectionEnd(
				new Boom('Connection Terminated by Server', { statusCode: DisconnectReason.connectionClosed }),
				'server'
			)
	)
	// Answer server-initiated pings (WAWebHandleStanzaCommon / WASmaxPingsServerPingRPC).
	// Unanswered server pings cause <stream:error><ping/></stream:error> kicks.
	ws.on('CB:iq,xmlns:urn:xmpp:ping', async (stanza: BinaryNode) => {
		if (stanza.attrs.type !== 'get') {
			return
		}

		await sendNode({
			tag: 'iq',
			attrs: {
				to: stanza.attrs.from || S_WHATSAPP_NET,
				type: 'result',
				id: stanza.attrs.id || generateMessageTag()
			}
		}).catch(err => {
			logger.warn({ err, id: stanza.attrs.id }, 'failed to reply to server ping')
		})
	})
	// QR gen
	ws.on('CB:iq,type:set,pair-device', async (stanza: BinaryNode) => {
		const generation = currentConnection()
		const isSameConnection = () =>
			generation === undefined ? !destroying && currentConnection() === undefined : currentConnection() === generation
		const iq: BinaryNode = {
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'result',
				id: stanza.attrs.id!
			}
		}
		await sendNode(iq)
		if (!isSameConnection()) return

		const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device')
		const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref')
		const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64')
		const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64')
		let currentRef: string | undefined
		// the adv secret is read per render: companion_reg_refresh rotates it while a QR is shown
		const renderQR = (ref: string) => {
			const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser)
			try {
				ev.emit('connection.update', { qr })
			} catch (error) {
				logger.error({ error: describeError(error) }, 'a listener failed on QR update')
			}
		}

		refreshPairingQR = () => {
			if (currentRef && ws.isOpen && isSameConnection()) {
				renderQR(currentRef)
			}
		}

		let qrMs = qrTimeout || 60_000 // time to let a QR live
		const genPairQR = () => {
			if (!ws.isOpen || !isSameConnection()) {
				return
			}

			const refNode = refNodes.shift()
			if (!refNode) {
				void onConnectionEnd(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }), 'local')
				return
			}

			currentRef = (refNode.content as Buffer).toString('utf-8')
			// set before the QR goes out: a listener may close the socket, which clears this timer
			qrTimer = setTimeout(genPairQR, qrMs)
			qrMs = qrTimeout || 20_000 // shorter subsequent qrs
			renderQR(currentRef)
		}

		genPairQR()
	})
	// The server retires the registration material of an unpaired companion. WA Web
	// (WAWebHandleCompanionReqRefreshNotification) accepts it with a companion_reg_refresh or
	// pair-device-rotate-qr child, generates a new adv secret and re-renders the QR from it.
	// The ref on screen has not expired, so it is shown again rather than spending the next one.
	ws.on('CB:notification,type:companion_reg_refresh', (node: BinaryNode) => {
		if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) {
			logger.warn({ attrs: node.attrs }, 'companion_reg_refresh without an expected child, ignoring')
			return
		}

		// a paired session, or a pending pairing-code link, is verified against the current secret
		if (creds.me) {
			logger.debug('ignoring companion_reg_refresh: pairing already completed or in progress')
			return
		}

		creds.advSecretKey = randomBytes(32).toString('base64')
		ev.emit('creds.update', { advSecretKey: creds.advSecretKey })
		logger.info('rotated adv secret on companion_reg_refresh')
		refreshPairingQR?.()
	})
	// device paired for the first time
	// if device pairs successfully, the server asks to restart the connection
	ws.on('CB:iq,,pair-success', async (stanza: BinaryNode) => {
		logger.debug('pair success recv')
		try {
			updateServerTimeOffset(stanza)
			const { reply, creds: updatedCreds } = configureSuccessfulPairing(stanza, creds)

			logger.info(
				{ platform: updatedCreds.platform },
				'pairing configured successfully, expect to restart the connection...'
			)

			if (updatedCreds.account) newlyPairedDevices.add(updatedCreds.account)
			ev.emit('creds.update', updatedCreds)
			ev.emit('connection.update', { isNewLogin: true, qr: undefined })

			await sendNode(reply)
			void sendUnifiedSession()
		} catch (error: any) {
			logger.info({ trace: error.stack }, 'error in pairing')
			void onConnectionEnd(error, 'local')
		}
	})
	// login complete
	ws.on('CB:success', async (node: BinaryNode) => {
		const generation = connectionGeneration
		const onLoginStepFailed = (err: unknown) => logger.warn({ err }, 'failed to send initial passive iq')
		let activeSettled: Promise<unknown> = Promise.resolve()
		try {
			updateServerTimeOffset(node)
			// WAWebHandleSuccess refreshes the media hosts alongside the passive tasks. Nothing waits for them here:
			// downloads have a default host and uploads join this lookup, so it needs a time limit of its own.
			void fetchMediaConn(false, atMost(LOGIN_MEDIA_CONN_TIMEOUT_MS)).catch((err: unknown) =>
				logger.warn({ err }, 'failed to pre-fetch media_conn after login')
			)

			// `active` starts the delivery of messages, which can use up and add pre-keys. The check comes first.
			// If the store or the server takes too long, the check goes on while the connection opens.
			await promiseTimeout<void>(LOGIN_STEP_TIMEOUT_MS, (resolve, reject) => {
				uploadPreKeysToServerIfRequired().then(resolve, reject)
			}).catch((err: unknown) => logger.warn({ err }, 'pre-key check is still running, opening without it'))
			if (generation !== connectionGeneration) return
			// WAWebPassiveModeManager doesn't wait for the answer either. The request is written before `open` is emitted,
			// so whatever an app sends then goes out after it.
			activeSettled = sendPassiveIq('active').catch(onLoginStepFailed)
		} catch (err) {
			onLoginStepFailed(err)
		}

		logger.info('opened connection to WA')
		clearTimeout(qrTimer) // will never happen in all likelyhood -- but just in case WA sends success on first try

		if (destroying || closed || generation !== connectionGeneration) {
			// this connection ended while the login steps above were running
			return
		}

		openedAt = performance.now()
		if (node.attrs.lid !== authState.creds.me?.lid) {
			try {
				ev.emit('creds.update', { me: { ...authState.creds.me!, lid: node.attrs.lid } })
			} catch (error) {
				logger.error({ error: describeError(error) }, 'a listener failed on creds update during login')
			}
		}

		// a listener can end the connection
		if (currentConnection() !== generation) return

		status = 'open'
		// Not at `open`: if the server drops every connection right after the login, the reconnect delays must still grow.
		// Set up before the event, as a listener can throw. Check `currentConnection()` so a drop that aborts `active`
		// before the next `startConnection()` cannot reset `reconnectAttempt`.
		void activeSettled.then(() => {
			if (currentConnection() === generation) reconnectAttempt = 0
		})
		// An application listener can throw before the remaining login work runs.
		void sendUnifiedSession()
		try {
			ev.emit('connection.update', { connection: 'open' })
		} catch (error) {
			logger.error({ error: describeError(error) }, 'a listener failed on open update')
		}

		if (currentConnection() !== generation) return

		settleConnect()

		// Validate our key-bundle against the server. The connection is open already, so nothing waits for it.
		digestKeyBundle().catch(e => {
			logger.warn({ e: describeError(e) }, 'failed to run digest after login')
		})

		if (node.attrs.lid && authState.creds.me?.id) {
			const myLID = node.attrs.lid
			process.nextTick(async () => {
				if (currentConnection() !== generation) return
				try {
					const myPN = authState.creds.me!.id

					// Store our own LID-PN mapping
					await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }])
					if (currentConnection() !== generation) return

					// Migrate our own sessions; migrateSession uses any stored device-list,
					// or falls back to stored session ids / primary device 0 plus our own device.
					await signalRepository.migrateSession(myPN, myLID)

					logger.info('Own LID session created successfully')
				} catch (error) {
					logger.error({ error: describeError(error) }, 'Failed to create own LID session')
				}
			})
		}
	})

	ws.on('CB:stream:error', (node: BinaryNode) => {
		const [reasonNode] = getAllBinaryNodeChildren(node)
		const { reason, statusCode } = getErrorCodeFromStreamError(node)
		logger.error(
			{ reason, code: node.attrs.code ?? reasonNode?.attrs.code, type: reasonNode?.attrs.type, statusCode },
			'stream errored out'
		)

		void onConnectionEnd(new Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }), 'server')
	})
	// stream fail, possible logout
	ws.on('CB:failure', (node: BinaryNode) => {
		const reason = +(node.attrs.reason || 500)
		try {
			ev.emit('connection.update', { loginFailure: parseLoginFailure(node) })
		} finally {
			// also when a listener throws
			void onConnectionEnd(new Boom('Connection Failure', { statusCode: reason, data: node.attrs }), 'server')
		}
	})

	ws.on('CB:ib,,downgrade_webclient', () => {
		void onConnectionEnd(
			new Boom('Multi-device beta not joined', { statusCode: DisconnectReason.multideviceMismatch }),
			'server'
		)
	})

	/**
	 * The server delivers the offline catch-up one batch per offline_batch request and
	 * holds the rest, live stanzas included, until asked again. WA Web
	 * (WAWebOfflineHandler) asks for the next batch as soon as the previous one
	 * has arrived, so keep asking until the offline end marker comes.
	 */
	const requestOfflineBatch = async () => {
		offlineStanzasSinceRequest = 0
		try {
			await sendNode({
				tag: 'ib',
				attrs: {},
				content: [{ tag: 'offline_batch', attrs: { count: OFFLINE_BATCH_SIZE.toString() } }]
			})
		} catch (error) {
			logger.warn({ error }, 'failed to request offline batch')
			// the server holds everything after the current batch until it is asked again,
			// so a lost request would stall the catch-up while the socket stays open
			if (offlineCatchUpActive && !closed && ws.isOpen) {
				clearTimeout(offlineBatchTimer)
				offlineBatchTimer = setTimeout(() => {
					offlineBatchTimer = undefined
					if (offlineCatchUpActive && !closed) {
						void requestOfflineBatch()
					}
				}, OFFLINE_BATCH_DEBOUNCE_MS)
			}
		}
	}

	const stopOfflineCatchUp = () => {
		offlineCatchUpActive = false
		offlineStanzasSinceRequest = 0
		clearTimeout(offlineBatchTimer)
		offlineBatchTimer = undefined
	}

	/** counts a stanza of the offline catch-up and asks for the next batch once the current one stops arriving */
	const noteOfflineStanza = (frame: BinaryNode) => {
		if (!offlineCatchUpActive || frame.attrs?.offline === undefined) {
			return
		}

		offlineStanzasSinceRequest += 1
		clearTimeout(offlineBatchTimer)
		offlineBatchTimer = setTimeout(() => {
			offlineBatchTimer = undefined
			if (closed || !offlineCatchUpActive || !offlineStanzasSinceRequest) {
				return
			}

			logger.debug({ received: offlineStanzasSinceRequest }, 'requesting next offline batch')
			void requestOfflineBatch()
		}, OFFLINE_BATCH_DEBOUNCE_MS)
	}

	ws.on('CB:ib,,offline_preview', async (node: BinaryNode) => {
		logger.info({ attrs: getBinaryNodeChild(node, 'offline_preview')?.attrs }, 'offline preview received')
		stopOfflineCatchUp()
		offlineCatchUpActive = true
		await requestOfflineBatch()
	})

	ws.on('CB:ib,,edge_routing', (node: BinaryNode) => {
		const edgeRoutingNode = getBinaryNodeChild(node, 'edge_routing')
		const routingInfo = getBinaryNodeChild(edgeRoutingNode, 'routing_info')
		if (routingInfo?.content) {
			authState.creds.routingInfo = Buffer.from(routingInfo?.content as Uint8Array)
			ev.emit('creds.update', authState.creds)
		}
	})

	let didStartBuffer = false
	let reportedOfflineEnd = false
	if (autoConnect) {
		startConnection()
	}

	// called when all offline notifs are handled
	ws.on('CB:ib,,offline', (node: BinaryNode) => {
		stopOfflineCatchUp()
		const child = getBinaryNodeChild(node, 'offline')
		const offlineNotifs = +(child?.attrs.count || 0)

		logger.info(`handled ${offlineNotifs} offline messages/notifications`)
		if (didStartBuffer) {
			didStartBuffer = false
			flushEvents(ev, logger)
			logger.trace('flushed events for initial buffer')
		}

		if (closed || reportedOfflineEnd) return
		reportedOfflineEnd = true
		const generation = connectionGeneration
		const report = () => {
			if (closed || generation !== connectionGeneration) return
			ev.emit('connection.update', { receivedPendingNotifications: true })
		}

		// The first login needs this update to start waiting for history. A reconnect can drain its queue first.
		if (!creds.accountSyncCounter || !ws.emit('offline-end', report)) report()
	})

	/** the availability last announced, which a name change must not alter */
	let isOnline = markOnlineOnConnect
	ev.on('connection.update', update => {
		isOnline = update.isOnline ?? isOnline
	})

	// update credentials when required
	ev.on('creds.update', update => {
		const name = update.me?.name
		// only when a new name has been received: most updates carry no `me`, and a nameless
		// presence is encoded as a bare <presence/>, which the server treats as "available"
		// the type goes along for the same reason (approach from zapo's sendPushNameUpdate)
		if (name && creds.me?.name !== name) {
			logger.debug('updated pushName')
			sendNode({
				tag: 'presence',
				attrs: { type: isOnline ? 'available' : 'unavailable', name: name.replace(/@/g, '') }
			}).catch(err => {
				logger.warn({ trace: err.stack }, 'error in sending presence update on name change')
			})
		}

		const { accountSettings } = creds
		Object.assign(creds, update)
		// a synced setting comes alone, and must not remove the others
		if (update.accountSettings) creds.accountSettings = { ...accountSettings, ...update.accountSettings }
	})

	const updateServerTimeOffset = ({ attrs }: BinaryNode) => {
		const tValue = attrs?.t
		if (!tValue) {
			return
		}

		const parsed = Number(tValue)
		if (Number.isNaN(parsed) || parsed <= 0) {
			return
		}

		const localMs = Date.now()
		serverTimeOffsetMs = parsed * 1000 - localMs
		logger.debug({ offset: serverTimeOffsetMs }, 'calculated server time offset')
	}

	const getUnifiedSessionId = () => {
		const offsetMs = 3 * TimeMs.Day
		const now = Date.now() + serverTimeOffsetMs
		const id = (now + offsetMs) % TimeMs.Week
		return id.toString()
	}

	const sendUnifiedSession = async () => {
		if (!ws.isOpen) {
			return
		}

		const node = {
			tag: 'ib',
			attrs: {},
			content: [
				{
					tag: 'unified_session',
					attrs: {
						id: getUnifiedSessionId()
					}
				}
			]
		}

		try {
			await sendNode(node)
		} catch (error) {
			logger.debug({ error }, 'failed to send unified_session telemetry')
		}
	}

	/** Runs `handler` once, when the socket is destroyed (`end()`, `destroy()`, or any close with `autoConnect`). */
	const registerSocketEndHandler = (handler: (error: Error | undefined) => void | Promise<void>) => {
		socketEndHandlers.push(handler)
	}

	/** Runs `handler` every time a connection ends, before `connection: 'close'` is emitted. */
	const registerConnectionEndHandler = (handler: (error: Error | undefined) => void | Promise<void>) => {
		connectionEndHandlers.push(handler)
	}

	/**
	 * Fetches your account's standing when it comes to restrictions.
	 * @returns Returns the state of the restrictions.
	 */
	const fetchAccountReachoutTimelock = async () => {
		const queryResult = await executeWMexQuery<{
			is_active?: boolean
			time_enforcement_ends?: string
			enforcement_type: ReachoutTimelockEnforcementType
		}>({}, QueryIds.REACHOUT_TIMELOCK, XWAPaths.xwa2_fetch_account_reachout_timelock, query, generateMessageTag)
		const result: ReachoutTimelockState = {
			isActive: !!queryResult?.is_active,
			timeEnforcementEnds:
				queryResult?.time_enforcement_ends && queryResult?.time_enforcement_ends !== '0'
					? new Date(parseInt(queryResult.time_enforcement_ends, 10) * 1000)
					: undefined,
			enforcementType: queryResult?.enforcement_type ?? ReachoutTimelockEnforcementType.DEFAULT
		}
		// WAWebMexFetchReachoutTimelockJob treats an empty answer as an error, so don't report it as a lifted restriction
		if (queryResult) {
			ev.emit('connection.update', { reachoutTimeLock: result })
		}

		return result
	}

	/**
	 * Fetches your account's new chat limits.
	 * @returns Returns the quota and the usage.
	 */
	const fetchNewChatMessageCap = async () => {
		return executeWMexQuery<NewChatMessageCapInfo>(
			{ input: { type: 'INDIVIDUAL_NEW_CHAT_MSG' } },
			QueryIds.MESSAGE_CAPPING_INFO,
			XWAPaths.xwa2_message_capping_info,
			query,
			generateMessageTag
		)
	}

	const fetchNewChatThreadCap = async () => {
		const cap = await executeWMexQuery<NewChatThreadCapInfo | null>(
			{ input: { type: 'INDIVIDUAL_NEW_CHAT_THREAD' } },
			QueryIds.THREAD_CAPPING_INFO,
			XWAPaths.xwa2_message_capping_info,
			query,
			generateMessageTag
		)
		// an empty answer doesn't mean that there is no limit (WAWebMexFetchNewChatMessageCappingInfoJob)
		if (!cap) throw new Boom('WhatsApp gave no limit of new chats', { statusCode: 502 })
		// a field without a value is null in the answer
		return Object.fromEntries(Object.entries(cap).filter(([, value]) => value !== null)) as NewChatThreadCapInfo
	}

	const waitForConnectionUpdate: WASocketConnection['waitForConnectionUpdate'] = (check, timeoutMs) => {
		let onAbort: (reason?: Error) => void
		let onUpdate: (update: Partial<ConnectionState>) => void
		const waiting = promiseTimeout<void>(timeoutMs, (resolve, reject) => {
			onAbort = reason =>
				reject(reason ?? new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
			if (destroying) return onAbort()

			onUpdate = async update => {
				if (update.connection === 'close') return onAbort(update.lastDisconnect?.error)
				try {
					if (await check(update)) resolve()
				} catch (err) {
					reject(err)
				}
			}

			pendingWaiterAborts.set(onAbort, true)
			ev.on('connection.update', onUpdate)
		}).finally(() => {
			pendingWaiterAborts.delete(onAbort)
			if (onUpdate) ev.off('connection.update', onUpdate)
		})
		// A caller can abandon a wait during teardown. Keep the rejection for callers that await it.
		waiting.catch(() => {})
		return waiting
	}

	return {
		type: 'md' as 'md',
		ws,
		ev,
		authState: { creds, keys },
		signalRepository,
		serverProps,
		get user() {
			return authState.creds.me
		},
		generateMessageTag,
		query,
		waitForMessage,
		waitForSocketOpen,
		sendRawMessage,
		sendNode,
		logout,
		end: callableFromHandler(end),
		connect,
		disconnect: callableFromHandler(disconnect),
		destroy: callableFromHandler(destroy),
		/** Where the socket is in its life. `sock.status` reads the same value. */
		getStatus: (): SocketStatus => status,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		onUnexpectedError,
		uploadPreKeys,
		uploadPreKeysToServerIfRequired,
		digestKeyBundle,
		rotateSignedPreKey,
		// Media routing: per-socket `media_conn`-derived host so
		// any layer above can route its downloads / uploads through the
		// shard WhatsApp assigned this connection.
		refreshMediaConn,
		getMediaHost,
		requestPairingCode,
		updateServerTimeOffset,
		sendUnifiedSession,
		wamBuffer: publicWAMBuffer,
		/** Waits for the connection to WA to reach a state */
		waitForConnectionUpdate,
		sendWAMBuffer,
		executeUSyncQuery,
		onWhatsApp,
		learnLIDMappings,
		fetchAccountReachoutTimelock,
		fetchNewChatMessageCap,
		fetchNewChatThreadCap
	}
}

/**
 * map the websocket error to the right type
 * so it can be retried by the caller
 * */
function mapWebSocketError(handler: (err: Error) => void) {
	return (error: Error) => {
		handler(new Boom(`WebSocket Error (${error?.message})`, { statusCode: getCodeFromWSError(error), data: error }))
	}
}
