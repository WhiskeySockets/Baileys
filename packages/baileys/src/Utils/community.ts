import { isJidGroup } from '../WABinary'
import { normalizeUserJid } from './user-jid'

export const isCommunityGroupJid = (id: unknown): id is string =>
	typeof id === 'string' && !!isJidGroup(id) && /^\d+(?:-\d+)?@g\.us$/.test(id)

// WAWebMexCommunityOwnerUpdateNotificationHandler accepts either user.jid or the older user_jid.
export const communityOwnerUpdate = (data: Record<string, unknown>) => {
	const payload = data.xwa2_notify_group_on_participants_roles_change as
		| {
				id?: unknown
				update_time?: unknown
				updated_by?: { id?: unknown; pn?: unknown }
				role_updates?: Array<{ new_role?: unknown; user?: { jid?: unknown }; user_jid?: unknown }>
		  }
		| undefined
	if (!isCommunityGroupJid(payload?.id)) return
	const time = Number(payload.update_time)
	if (!Number.isSafeInteger(time) || time <= 0) return
	const role = Array.isArray(payload.role_updates) ? payload.role_updates[0] : undefined
	if (role?.new_role !== 'SUPERADMIN_MEMBER') return
	const owner = normalizeUserJid(role.user?.jid || role.user_jid)
	if (!owner) return
	const author = normalizeUserJid(payload.updated_by?.id)
	const authorPn = normalizeUserJid(payload.updated_by?.pn)
	return {
		timestamp: Math.floor(time / 1000),
		id: payload.id,
		owner,
		...(author ? { author } : {}),
		...(authorPn ? { authorPn } : {})
	}
}
