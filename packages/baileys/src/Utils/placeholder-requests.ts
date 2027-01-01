import { randomBytes } from 'crypto'
import type { CacheStore, WAMessageKey } from '../Types'
import {
	areJidsSameUser,
	isHostedLidUser,
	isHostedPnUser,
	isJidBroadcast,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidDecode
} from '../WABinary'
import { OnDemandLRU } from './bounded-lru'

type PlaceholderRequest = { key: WAMessageKey; cacheKey: string; requestId?: string }

/** Part of the keys made here, so that no message ID can be the same as one of them */
const OWN_KEY = randomBytes(8).toString('hex')

/** The messages the phone was asked for, by ID. Shared by the sockets that use the same cache, like its entries. */
const requestsByCache = new WeakMap<CacheStore, OnDemandLRU<string, PlaceholderRequest[]>>()

const addressKind = (jid: string) =>
	isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : isPnUser(jid) || isHostedPnUser(jid) ? 'pn' : jidDecode(jid)?.server

type Address = string | null | undefined

/** undefined when it can't be told, as one side has only the LID and the other only the phone number */
const isSameAddress = (first: Address[], second: Address[]) => {
	let isSame: boolean | undefined
	for (const a of first) {
		for (const b of second) {
			if (!a || !b || addressKind(a) !== addressKind(b)) continue
			if (areJidsSameUser(a, b)) return true
			isSame = false
		}
	}

	return isSame
}

/** Whether two keys with the same ID belong to one message, or undefined when it can't be told. */
export const isSameMessage = (first: WAMessageKey, second: WAMessageKey) => {
	if (!first.fromMe !== !second.fromMe) return false
	const isSameChat = isSameAddress([first.remoteJid, first.remoteJidAlt], [second.remoteJid, second.remoteJidAlt])
	const hasAuthor = isJidGroup(first.remoteJid!) || isJidBroadcast(first.remoteJid!)
	if (!isSameChat || !hasAuthor || first.fromMe) return isSameChat
	return isSameAddress([first.participant, first.participantAlt], [second.participant, second.participantAlt])
}

/**
 * Where a message has its entry in the placeholder cache: under its ID, unless the phone was asked for another
 * message with that ID before.
 */
export const getPlaceholderCacheKey = (cache: CacheStore, key: WAMessageKey): string => {
	const requests = requestsByCache.get(cache)?.get(key.id!)
	if (!requests) return key.id!
	const request = requests.find(request => isSameMessage(request.key, key))
	return request?.cacheKey ?? `${key.id}:${key.remoteJid}:${key.fromMe ? 'me' : key.participant || ''}:${OWN_KEY}`
}

/** Remembers that the phone is asked for a message. `cacheKey` is where its cache entry goes. */
export const addPlaceholderRequest = (cache: CacheStore, key: WAMessageKey): PlaceholderRequest => {
	const cacheKey = getPlaceholderCacheKey(cache, key)
	let byId = requestsByCache.get(cache)
	if (!byId) {
		byId = new OnDemandLRU(4096)
		requestsByCache.set(cache, byId)
	}

	const requests = byId.get(key.id!) ?? []
	let request = requests.find(request => request.cacheKey === cacheKey)
	if (!request) {
		request = { key, cacheKey }
		byId.set(key.id!, [...requests, request].slice(-64))
	}

	return request
}

/** Takes what was saved about a message the phone sent, and leaves the entry of another one with the same ID. */
export const takePlaceholder = async <T extends { key?: WAMessageKey }>(
	cache: CacheStore,
	key: WAMessageKey,
	requestId: string | null | undefined
): Promise<T | true | undefined> => {
	const requests = requestsByCache.get(cache)?.get(key.id!) ?? []
	// the answer names its request, which tells the message even when the addresses can't be compared
	const request =
		requests.find(request => requestId && request.requestId === requestId) ??
		requests.find(request => isSameMessage(request.key, key))
	const cacheKey = request?.cacheKey ?? key.id!
	const saved = await cache.get<T | true>(cacheKey)
	// the entry can be older than the requests, e.g. from before a restart, so its own key comes first
	const savedKey = (saved && saved !== true && saved.key) || (request ?? requests[0])?.key
	const isSame = savedKey && isSameMessage(savedKey, key)
	if (isSame === false || (!request && !isSame && requests.length > 1)) return
	await cache.del(cacheKey)
	return saved
}
