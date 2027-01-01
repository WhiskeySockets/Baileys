import type NodeCache from '@cacheable/node-cache'
import {
	areJidsSameUser,
	type BinaryNode,
	getBinaryNodeChild,
	isHostedLidUser,
	isLidUser,
	jidDecode
} from '../WABinary'
import { describeError } from './describe-error'
import { isStringNullOrEmpty } from './generics'
import type { ILogger } from './logger'

/** What was done about a changed security code. `action` tells which case it was. */
export type IdentityChangeResult =
	| { action: 'no_identity_node' }
	| { action: 'invalid_notification' }
	| {
			action: 'skipped_companion_device'
			/** The device it was about. */
			device: number
	  }
	| { action: 'skipped_self_primary' }
	| { action: 'debounced' }
	| { action: 'skipped_offline' }
	| { action: 'skipped_no_session' }
	| { action: 'session_refreshed' }
	| {
			action: 'session_refresh_failed'
			/** The error. */
			error: unknown
	  }

/** What {@link handleIdentityChange} needs from the socket. */
export type IdentityChangeContext = {
	/** Your own JID. */
	meId: string | undefined
	/** Your own LID. */
	meLid: string | undefined
	/** Tells whether there is a session with a contact. */
	validateSession: (jid: string) => Promise<{ exists: boolean; reason?: string }>
	/** Makes a session. With `force`, also if there is one already. */
	assertSessions: (jids: string[], force?: boolean) => Promise<boolean>
	/** Remembers the contacts handled a moment ago, so they aren't handled twice. */
	debounceCache: NodeCache<boolean>
	/** Gets what was done. */
	logger: ILogger
	/**
	 * The contacts whose sessions are being made anew, so two changes at once don't collide. Pass the same set every
	 * time. Without it, one is kept for each `debounceCache`.
	 */
	inFlightRefreshes?: Set<string>
	/**
	 * Invoked right before `assertSessions` is called for an existing-session identity change.
	 * Used to kick off fire-and-forget side effects (e.g. tctoken re-issuance) in the same
	 * order WA Web does — i.e. before the E2E session is re-established.
	 * Must not throw; implementations are responsible for their own error handling.
	 */
	onBeforeSessionRefresh?: (jid: string) => void
	/**
	 * Invoked for every non-debounced primary identity change — including offline notifications
	 * and peers without an existing 1:1 session — matching WAWebHandleIdentityChange ->
	 * WAWebIdentityChangeApi.clearDeviceRecordForIdentityChange.
	 */
	onIdentityChange?: (jid: string, info: { lid?: string; offline: boolean }) => Promise<void> | void
}

// The socket uses a lighter cache. Callers with an IdentityChangeContext still have the full NodeCache API.
type HandlerContext = Omit<IdentityChangeContext, 'debounceCache'> & {
	debounceCache: {
		get(key: string): boolean | undefined
		set(key: string, value: boolean): unknown
	}
}

const inFlightByDebounceCache = new WeakMap<object, Set<string>>()

const inFlightSet = (ctx: HandlerContext): Set<string> => {
	if (ctx.inFlightRefreshes) return ctx.inFlightRefreshes
	let set = inFlightByDebounceCache.get(ctx.debounceCache)
	if (!set) {
		set = new Set()
		inFlightByDebounceCache.set(ctx.debounceCache, set)
	}

	return set
}

/**
 * Handles the notification that a contact's security code changed, usually because they reinstalled WhatsApp.
 * Makes a new session if there was one.
 *
 * @param node - the notification
 * @param ctx - your account, and how to make sessions
 * @returns what was done
 */
export async function handleIdentityChange(node: BinaryNode, ctx: HandlerContext): Promise<IdentityChangeResult>
// the last signature is the one that `Parameters<typeof handleIdentityChange>` sees
export async function handleIdentityChange(node: BinaryNode, ctx: IdentityChangeContext): Promise<IdentityChangeResult>
export async function handleIdentityChange(node: BinaryNode, ctx: HandlerContext): Promise<IdentityChangeResult> {
	const inFlightRefreshes = inFlightSet(ctx)
	const from = node.attrs.from
	if (!from) {
		return { action: 'invalid_notification' }
	}

	const identityNode = getBinaryNodeChild(node, 'identity')
	if (!identityNode) {
		return { action: 'no_identity_node' }
	}

	const decoded = jidDecode(from)
	ctx.logger.info({ server: decoded?.server, device: decoded?.device ?? 0 }, 'identity changed')
	ctx.logger.debug({ jid: from }, 'identity change target')

	if (decoded?.device && decoded.device !== 0) {
		ctx.logger.debug({ jid: from, device: decoded.device }, 'ignoring identity change from companion device')
		return { action: 'skipped_companion_device', device: decoded.device }
	}

	// areJidsSameUser compares only the user part, and a phone number can share digits with a LID
	const isLid = isLidUser(from) || isHostedLidUser(from)
	const isSelfPrimary = isLid
		? !!ctx.meLid && areJidsSameUser(from, ctx.meLid)
		: !!ctx.meId && areJidsSameUser(from, ctx.meId)
	if (isSelfPrimary) {
		ctx.logger.info({ server: decoded?.server }, 'self primary identity changed')
		return { action: 'skipped_self_primary' }
	}

	if (ctx.debounceCache.get(from)) {
		ctx.logger.debug({ jid: from }, 'skipping identity assert (debounced)')
		return { action: 'debounced' }
	}

	// Even if the debounce TTL has elapsed, a previous refresh for
	// this jid may still be running. Skip rather than racing it.
	if (inFlightRefreshes.has(from)) {
		// Reported as `debounced`: adding a result variant would break exhaustive
		// switches in callers written against 7.0.x.
		ctx.logger.debug({ jid: from }, 'skipping identity assert (refresh already in flight)')
		return { action: 'debounced' }
	}

	ctx.debounceCache.set(from, true)

	const isOfflineNotification = !isStringNullOrEmpty(node.attrs.offline)
	if (ctx.onIdentityChange) {
		try {
			await ctx.onIdentityChange(from, { lid: node.attrs.lid, offline: isOfflineNotification })
		} catch (error) {
			ctx.logger.warn({ err: describeError(error), server: decoded?.server }, 'failed to run identity change hook')
			ctx.logger.debug({ jid: from }, 'identity change hook failure target')
		}
	}

	const hasExistingSession = await ctx.validateSession(from)

	if (!hasExistingSession.exists) {
		ctx.logger.debug({ jid: from }, 'no old session, skipping session refresh')
		return { action: 'skipped_no_session' }
	}

	ctx.logger.debug({ jid: from }, 'old session exists, will refresh session')

	if (isOfflineNotification) {
		ctx.logger.debug({ jid: from }, 'skipping session refresh during offline processing')
		return { action: 'skipped_offline' }
	}

	ctx.onBeforeSessionRefresh?.(from)

	inFlightRefreshes.add(from)
	try {
		await ctx.assertSessions([from], true)
		return { action: 'session_refreshed' }
	} catch (error) {
		ctx.logger.warn(
			{ error: describeError(error), server: decoded?.server },
			'failed to assert sessions after identity change'
		)
		ctx.logger.debug({ jid: from }, 'identity change session assert failure target')
		return { action: 'session_refresh_failed', error }
	} finally {
		inFlightRefreshes.delete(from)
	}
}
