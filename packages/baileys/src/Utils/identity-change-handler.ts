import NodeCache from '@cacheable/node-cache'
import { areJidsSameUser, type BinaryNode, getBinaryNodeChild, jidDecode } from '../WABinary'
import { isStringNullOrEmpty } from './generics'
import type { ILogger } from './logger'

export type IdentityChangeResult =
	| { action: 'no_identity_node' }
	| { action: 'invalid_notification' }
	| { action: 'skipped_companion_device'; device: number }
	| { action: 'skipped_self_primary' }
	| { action: 'debounced' }
	| { action: 'skipped_offline' }
	| { action: 'skipped_no_session' }
	| { action: 'session_refreshed' }
	| { action: 'session_refresh_failed'; error: unknown }

export type IdentityChangeContext = {
	meId: string | undefined
	meLid: string | undefined
	validateSession: (jid: string) => Promise<{ exists: boolean; reason?: string }>
	assertSessions: (jids: string[], force?: boolean) => Promise<boolean>
	debounceCache: NodeCache<boolean>
	logger: ILogger
	/**
	 * Tracks identity-change refreshes currently in flight, keyed by jid (M11
	 * fix). A long-running `assertSessions` previously outlived the debounce
	 * TTL, letting a second identity change for the same jid race a parallel
	 * refresh and overwrite each other. The set MUST be the same instance for
	 * every invocation in a socket lifetime — otherwise the guard is moot.
	 * Optional for callers written against 7.0.x: when omitted, one set is kept
	 * per `debounceCache` instance, which is already per socket.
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

const inFlightByDebounceCache = new WeakMap<object, Set<string>>()

const inFlightSet = (ctx: IdentityChangeContext): Set<string> => {
	if (ctx.inFlightRefreshes) return ctx.inFlightRefreshes
	let set = inFlightByDebounceCache.get(ctx.debounceCache)
	if (!set) {
		set = new Set()
		inFlightByDebounceCache.set(ctx.debounceCache, set)
	}

	return set
}

export async function handleIdentityChange(
	node: BinaryNode,
	ctx: IdentityChangeContext
): Promise<IdentityChangeResult> {
	const inFlightRefreshes = inFlightSet(ctx)
	const from = node.attrs.from
	if (!from) {
		return { action: 'invalid_notification' }
	}

	const identityNode = getBinaryNodeChild(node, 'identity')
	if (!identityNode) {
		return { action: 'no_identity_node' }
	}

	ctx.logger.info({ jid: from }, 'identity changed')

	const decoded = jidDecode(from)
	if (decoded?.device && decoded.device !== 0) {
		ctx.logger.debug({ jid: from, device: decoded.device }, 'ignoring identity change from companion device')
		return { action: 'skipped_companion_device', device: decoded.device }
	}

	const isSelfPrimary = ctx.meId && (areJidsSameUser(from, ctx.meId) || (ctx.meLid && areJidsSameUser(from, ctx.meLid)))
	if (isSelfPrimary) {
		ctx.logger.info({ jid: from }, 'self primary identity changed')
		return { action: 'skipped_self_primary' }
	}

	if (ctx.debounceCache.get(from)) {
		ctx.logger.debug({ jid: from }, 'skipping identity assert (debounced)')
		return { action: 'debounced' }
	}

	// M11 fix: even if the debounce TTL has elapsed, a previous refresh for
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
			ctx.logger.warn({ err: error, jid: from }, 'failed to run identity change hook')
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
		ctx.logger.warn({ error, jid: from }, 'failed to assert sessions after identity change')
		return { action: 'session_refresh_failed', error }
	} finally {
		inFlightRefreshes.delete(from)
	}
}
