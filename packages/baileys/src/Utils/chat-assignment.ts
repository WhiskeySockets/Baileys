import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { LIDMappingStore } from '../Signal/lid-mapping'
import type {
	AssignmentEventMap,
	BaileysEventEmitter,
	BusinessAgent,
	BusinessAgentUpdate,
	ChatAssignmentUpdate,
	ChatMutation,
	Contact,
	LTHashState
} from '../Types'
import { isLidUser, isPnUser, jidDecode, jidNormalizedUser } from '../WABinary'

type Directory = NonNullable<LTHashState['chatAssignments']>
type StoredAgent = Directory['agents'][number]
type Mapping = Pick<LIDMappingStore, 'getLIDForPN' | 'getPNForLID'>
export type AssignmentUpdate = BusinessAgentUpdate | ChatAssignmentUpdate

export const agentIdOf = (agent: string | BusinessAgent) => {
	const id = typeof agent === 'string' ? agent : agent?.id
	if (!id?.trim()) throw new Boom('Missing business agent ID', { statusCode: 400 })
	return id
}

export const chatJid = (jid: string) => {
	if (!/^[^@\s]+@[^@\s]+$/.test(jid) || !jidDecode(jid)?.user) return undefined
	return jidNormalizedUser(jid)
}

export const alternateChat = async (jid: string, mapping: Mapping) => {
	let alternate: string | null = null
	if (isPnUser(jid)) alternate = await mapping.getLIDForPN(jid, { useUSync: false })
	else if (isLidUser(jid)) alternate = await mapping.getPNForLID(jid)
	// the mapping store returns device addresses such as `123:0@s.whatsapp.net`
	return alternate && jidNormalizedUser(alternate)
}

// A chat can be stored under both addresses if it was assigned before their mapping was known.
// Entries are kept in the order they were written, so the last one is current.
const currentEntry = async (order: string[], jid: string, mapping: Mapping) => {
	const alternate = await alternateChat(jid, mapping)
	return alternate && order.indexOf(alternate) > order.indexOf(jid) ? alternate : jid
}

export const assignedAgent = async (chats: Directory['chats'], jid: string, mapping: Mapping) =>
	chats[await currentEntry(Object.keys(chats), jid, mapping)]

export const assignedChats = async (chats: Directory['chats'], agentId: string, mapping: Mapping) => {
	const order = Object.keys(chats)
	const current: string[] = []
	for (const jid of order) {
		if (chats[jid] === agentId && (await currentEntry(order, jid, mapping)) === jid) current.push(jid)
	}

	return current
}

export const describeAgent = (agent: StoredAgent, me?: Contact): BusinessAgent => {
	const own = jidDecode(me?.id)
	return {
		...agent,
		name: agent.deviceId === 0 ? me?.name || me?.verifiedName || agent.name : agent.name,
		isMe: !!own && (own.device ?? 0) === agent.deviceId
	}
}

export const parseAssignment = (mutation: ChatMutation, me?: Contact): AssignmentUpdate | undefined => {
	const {
		index,
		operation,
		syncAction: { value }
	} = mutation
	const [verb, id] = index
	if (index.length !== 2 || typeof id !== 'string' || !id) return
	const removed = operation === proto.SyncdMutation.SyncdOperation.REMOVE
	if (verb === 'deviceAgent') {
		const action = value?.agentAction
		if (!removed && !action) return
		// protobufjs inherits a zero default even for an absent deviceId.
		const deviceId = action && Object.prototype.hasOwnProperty.call(action, 'deviceId') ? (action.deviceId ?? -1) : -1
		return { ...describeAgent({ id, name: action?.name ?? '', deviceId, deleted: !!action?.isDeleted }, me), removed }
	}

	if (verb === 'agentChatAssignment' && !removed && value?.chatAssignment) {
		const jid = chatJid(id)
		if (jid) return { jid, agentId: value.chatAssignment.deviceAgentId ?? '' }
	}
}

export const emitAssignmentUpdate = (
	ev: Pick<BaileysEventEmitter<AssignmentEventMap>, 'emit'>,
	update: AssignmentUpdate
) => {
	if ('jid' in update) ev.emit('chat-assignment.update', update)
	else ev.emit('agent.update', update)
}

/** A snapshot lists only what exists, so report what is gone once the sync that used it has finished. */
export const missingAfterSnapshot = async (
	previous: Directory | undefined,
	next: Directory | undefined,
	updates: AssignmentUpdate[],
	mapping: Mapping,
	me?: Contact
) => {
	const missing: AssignmentUpdate[] = []
	if (!next) return missing
	const agents = new Set(next.agents.map(({ id }) => id))
	const reported = new Set(updates.map(update => ('jid' in update ? update.jid : update.id)))
	for (const [jid, agentId] of Object.entries(previous?.chats ?? {})) {
		if (!agentId || next.chats[jid] || reported.has(jid)) continue
		// The directory is already saved, so a failed lookup must not hide that the entry is gone.
		const alternate = await alternateChat(jid, mapping).catch(() => null)
		if (!alternate || (!next.chats[alternate] && !reported.has(alternate))) missing.push({ jid, agentId: '' })
	}

	for (const agent of previous?.agents ?? []) {
		if (!agents.has(agent.id) && !reported.has(agent.id)) missing.push({ ...describeAgent(agent, me), removed: true })
	}

	return missing
}

/** Build a new value before committing the collection so a failed write leaves the previous state intact. */
export const applyAssignments = async (
	previous: Directory | undefined,
	mutations: ChatMutation[],
	mapping: Mapping,
	me?: Contact,
	historical = 0
) => {
	const agents = new Map(previous?.agents.map(agent => [agent.id, agent]))
	const chats = { ...previous?.chats }
	const updates: AssignmentUpdate[] = []
	for (const [position, mutation] of mutations.entries()) {
		const fresh = position >= historical
		const update = parseAssignment(mutation, me)
		if (!update) continue
		if ('jid' in update) {
			const { jid, agentId } = update
			const alternate = await alternateChat(jid, mapping)
			if (alternate) delete chats[alternate]
			delete chats[jid]
			// Remember a clear until the other address is known, as it may hold an older assignment.
			if (agentId || (!alternate && (isPnUser(jid) || isLidUser(jid)))) chats[jid] = agentId

			// Keep unresolved assignments in the same record. A later SET can
			// replace or cancel them before the agent reaches this device.
			if (fresh && (!agentId || agents.has(agentId))) updates.push(update)
			continue
		}

		const { id, name, deviceId, deleted, removed } = update
		const old = agents.get(id)
		if (removed) {
			agents.delete(id)
			if (fresh) updates.push(old ? { ...describeAgent(old, me), removed } : update)
			continue
		}

		agents.set(id, { id, name, deviceId, deleted })
		if (!fresh) continue
		updates.push(update)
		if (!old) {
			for (const jid of await assignedChats(chats, id, mapping)) updates.push({ jid, agentId: id })
		}
	}

	return { agents: [...agents.values()], chats, updates }
}
