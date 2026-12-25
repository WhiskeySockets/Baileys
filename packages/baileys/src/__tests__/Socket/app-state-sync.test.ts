import { jest } from '@jest/globals'
import { createCipheriv } from 'crypto'
import { EventEmitter } from 'events'
import { proto } from 'protococktail'
import type { SignalKeyStore, WAPatchCreate, WAPatchName } from '../../Types'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

let socket: object
jest.unstable_mockModule('../../Socket/socket', () => ({ makeSocket: () => socket }))

const { makeChatsSocket } = await import('../../Socket/chats')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeEventBuffer } = await import('../../Utils/event-buffer')
const { encodeSyncdPatch, newLTHashState } = await import('../../Utils/chat-utils')
const { registerAppStateKeyRequester } = await import('../../Utils/app-state')
const { hmacSign } = await import('../../Utils/crypto')
const { getMediaKeys } = await import('../../Utils/messages-media')
const { addTransactionCapability, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { makeSession } = await import('../TestUtils/session')

const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const me = { id: '15550000001:2@s.whatsapp.net', name: 'Test User' }

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})

async function setup(wrapKeys = (keys: SignalKeyStore): SignalKeyStore => keys) {
	const { state, clear } = await makeSession()
	state.keys = wrapKeys(state.keys)
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({ test: 'app-state-sync' })
	logger.level = 'silent'
	const ev = makeEventBuffer(logger)
	cleanup.push(() => ev.destroy(), clear)
	state.creds.me = me
	state.creds.myAppStateKeyId = keyId
	await state.keys.set({
		'app-state-sync-key': { [keyId]: key }
	})

	const requests: BinaryNode[] = []
	const responses: Array<(collection: BinaryNode) => BinaryNode> = []

	socket = {
		ev,
		authState: state,
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: (close: () => void) => cleanup.push(close),
		registerConnectionEndHandler: () => {},
		getMediaHost: () => undefined,
		signalRepository: {
			lidMapping: {
				getLIDForPN: async () => null,
				getPNForLID: async () => null
			}
		},
		query: async (iq: BinaryNode) => {
			const collection = getBinaryNodeChild(getBinaryNodeChild(iq, 'sync'), 'collection')!
			requests.push(collection)
			const responder = responses.shift()
			const colReply: BinaryNode = responder
				? responder(collection)
				: { tag: 'collection', attrs: { name: collection.attrs.name!, has_more_patches: 'false' }, content: [] }
			return {
				tag: 'iq',
				attrs: {},
				content: [{ tag: 'sync', attrs: {}, content: [colReply] }]
			}
		}
	}

	const sock = makeChatsSocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger,
		emitOwnEvents: true
	})

	return { sock, state, ev, requests, responses }
}

const patchReply = (name: WAPatchName, patches: proto.ISyncdPatch[], more = false): BinaryNode => ({
	tag: 'collection',
	attrs: { name, has_more_patches: String(more) },
	content: patches.map(patch => ({
		tag: 'patch',
		attrs: {},
		content: proto.SyncdPatch.encode(patch).finish()
	}))
})

describe('app-state missing-key request flow', () => {
	it('requests missing key IDs for a REMOVE mutation once and re-syncs when the key arrives', async () => {
		const { sock, state, ev, responses } = await setup()
		const requestedKeys: string[][] = []
		registerAppStateKeyRequester(ev, async keyIds => {
			requestedKeys.push(keyIds)
		})

		const missingKeyId = Buffer.from('missing-remove-key').toString('base64')
		const missingKey = { keyData: Buffer.alloc(32, 9) }

		const jid = '15555550101@s.whatsapp.net'
		const setPatch: WAPatchCreate = {
			type: 'critical_unblock_low',
			apiVersion: 2,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['contact', jid],
			syncAction: { contactAction: { fullName: 'Alice' } }
		}
		const set = await encodeSyncdPatch(setPatch, keyId, newLTHashState(), async () => key)
		const remove = await encodeSyncdPatch(
			{
				...setPatch,
				operation: proto.SyncdMutation.SyncdOperation.REMOVE,
				syncAction: { contactAction: {} }
			},
			missingKeyId,
			set.state,
			async () => missingKey
		)
		const removePatch = { ...remove.patch, version: { version: remove.state.version } }

		await state.keys.set({ 'app-state-sync-version': { critical_unblock_low: set.state } })

		// MAX_SYNC_ATTEMPTS = 2 failures before marking blocked and requesting the missing key
		responses.push(
			() => patchReply('critical_unblock_low', [removePatch]),
			() => patchReply('critical_unblock_low', [removePatch])
		)
		await sock.resyncAppState(['critical_unblock_low'], false)
		await new Promise(resolve => setImmediate(resolve))

		expect(requestedKeys).toEqual([[missingKeyId]])

		// Repeating the failure before the key arrives does not spam duplicate requests
		responses.push(
			() => patchReply('critical_unblock_low', [removePatch]),
			() => patchReply('critical_unblock_low', [removePatch])
		)
		await sock.resyncAppState(['critical_unblock_low'], false)
		await new Promise(resolve => setImmediate(resolve))
		expect(requestedKeys).toEqual([[missingKeyId]])

		// Once the key arrives and creds.update emits myAppStateKeyId, the blocked collection re-syncs
		await state.keys.set({ 'app-state-sync-key': { [missingKeyId]: missingKey } })
		responses.push(() => patchReply('critical_unblock_low', [removePatch]))
		ev.emit('creds.update', { myAppStateKeyId: missingKeyId })

		// the re-sync runs in the background
		const getVersion = async () =>
			(await state.keys.get('app-state-sync-version', ['critical_unblock_low'])).critical_unblock_low?.version
		const deadline = Date.now() + 4_000
		while ((await getVersion()) !== 2 && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(await getVersion()).toBe(2)
	})
})

async function makeEncryptedSnapshot(patches: proto.ISyncdPatch[]) {
	const { version, keyId: patchKeyId, snapshotMac: mac } = patches.at(-1)!
	const records = patches.flatMap(({ mutations }) => mutations?.flatMap(m => (m.record ? [m.record] : [])) ?? [])
	const mediaKey = Buffer.alloc(32, 11)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'md-app-state')
	const plain = proto.SyncdSnapshot.encode({ version, keyId: patchKeyId, mac, records }).finish()
	const cipher = createCipheriv('aes-256-cbc', cipherKey!, iv!)
	const enc = Buffer.concat([cipher.update(plain), cipher.final()])
	const body = Buffer.concat([enc, hmacSign(Buffer.concat([iv!, enc]), macKey!).subarray(0, 10)])
	jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array(body)))
	cleanup.push(() => {
		jest.restoreAllMocks()
	})
	return proto.ExternalBlobReference.encode({ mediaKey, directPath: '/snapshot' }).finish()
}

describe('app-state snapshot recovery and 409 conflict retry', () => {
	it('requests version 0 on snapshot retry and accepts a recovery snapshot with has_more_patches', async () => {
		const { sock, state, requests, responses } = await setup()
		const jid = '15555550101@s.whatsapp.net'

		const p1 = await encodeSyncdPatch(
			{
				type: 'regular_low',
				apiVersion: 5,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['pin_v1', jid],
				syncAction: { pinAction: { pinned: true } }
			},
			keyId,
			newLTHashState(),
			async () => key
		)
		const p2 = await encodeSyncdPatch(
			{
				type: 'regular_low',
				apiVersion: 5,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['pin_v1', jid],
				syncAction: { pinAction: { pinned: false } }
			},
			keyId,
			p1.state,
			async () => key
		)
		const patch1 = { ...p1.patch, version: { version: p1.state.version } }
		const patch2 = { ...p2.patch, version: { version: p2.state.version } }
		const snapshotBlob = await makeEncryptedSnapshot([patch1])

		// Local state is at version 2 (ahead of the recovery snapshot's version 1)
		await state.keys.set({ 'app-state-sync-version': { regular_low: p2.state } })

		responses.push(
			// 1st attempt fails (non-advancing page), forcing a snapshot recovery retry
			() => patchReply('regular_low', [], true),
			// 2nd attempt (retry) receives snapshot v1 with has_more_patches=true
			() => ({
				tag: 'collection',
				attrs: { name: 'regular_low', has_more_patches: 'true' },
				content: [{ tag: 'snapshot', attrs: {}, content: snapshotBlob }]
			}),
			// 3rd request receives catch-up patch v2
			() => patchReply('regular_low', [patch2], false)
		)

		await sock.resyncAppState(['regular_low'], false)

		expect(requests.map(r => ({ version: r.attrs.version, snapshot: r.attrs.return_snapshot }))).toEqual([
			{ version: '2', snapshot: 'false' },
			{ version: '0', snapshot: 'true' },
			{ version: '1', snapshot: 'false' }
		])
		expect((await state.keys.get('app-state-sync-version', ['regular_low'])).regular_low?.version).toBe(2)
	})

	it('gives up, asks for the key and keeps the saved state when the page after the snapshot keeps failing', async () => {
		const { sock, state, ev, requests, responses } = await setup()
		const requestedKeys: string[][] = []
		registerAppStateKeyRequester(ev, async keyIds => {
			requestedKeys.push(keyIds)
		})
		const pin = (pinned: boolean): WAPatchCreate => ({
			type: 'regular_low',
			apiVersion: 5,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['pin_v1', '15555550101@s.whatsapp.net'],
			syncAction: { pinAction: { pinned } }
		})
		const missingKeyId = Buffer.from('missing-key').toString('base64')
		const p1 = await encodeSyncdPatch(pin(true), keyId, newLTHashState(), async () => key)
		const p2 = await encodeSyncdPatch(pin(false), keyId, p1.state, async () => key)
		const p3 = await encodeSyncdPatch(pin(true), missingKeyId, p2.state, async () => ({
			keyData: Buffer.alloc(32, 9)
		}))
		const [patch1, patch2, patch3] = [p1, p2, p3].map(({ patch, state: { version } }) => ({
			...patch,
			version: { version }
		}))
		const snapshotBlob = await makeEncryptedSnapshot([patch1!])
		// local state is ahead of the snapshot
		await state.keys.set({ 'app-state-sync-version': { regular_low: { ...p2.state, version: 5 } } })

		const answer = (collection: BinaryNode): BinaryNode => {
			if (collection.attrs.return_snapshot === 'true') {
				return {
					tag: 'collection',
					attrs: { name: 'regular_low', has_more_patches: 'true' },
					content: [{ tag: 'snapshot', attrs: {}, content: snapshotBlob }]
				}
			}

			return patchReply('regular_low', [collection.attrs.version === '1' ? patch2! : patch3!], true)
		}

		// enough for several rounds of snapshot, good patch and failing patch
		responses.push(...Array.from({ length: 12 }, () => answer))
		await sock.resyncAppState(['regular_low'], false)

		expect(requests.map(r => r.attrs.version)).toEqual(['5', '0', '1', '2'])
		expect(requestedKeys).toEqual([[missingKeyId]])
		const saved = await state.keys.get('app-state-sync-version', ['regular_low'])
		expect(saved.regular_low?.version).toBe(5)
	})

	const label = (name: string): WAPatchCreate => ({
		type: 'regular',
		apiVersion: 3,
		operation: proto.SyncdMutation.SyncdOperation.SET,
		index: ['label_edit', '1'],
		syncAction: { labelEditAction: { name, color: 1, deleted: false } }
	})

	/** two versions of a label, and a snapshot that only has the first */
	const makeLabelHistory = async () => {
		const l1 = await encodeSyncdPatch(label('Old'), keyId, newLTHashState(), async () => key)
		const l2 = await encodeSyncdPatch(label('New'), keyId, l1.state, async () => key)
		const patches = [l1, l2].map(({ patch, state: { version } }) => ({ ...patch, version: { version } }))
		const content = await makeEncryptedSnapshot(patches.slice(0, 1))
		const snapshot = (): BinaryNode => ({
			tag: 'collection',
			attrs: { name: 'regular', has_more_patches: 'true' },
			content: [{ tag: 'snapshot', attrs: {}, content }]
		})
		return { patches, states: [l1.state, l2.state], snapshot }
	}

	it('keeps the newer saved state when a recovery ends before reaching it', async () => {
		const { sock, state, requests, responses } = await setup()
		const { states, snapshot } = await makeLabelHistory()
		await state.keys.set({ 'app-state-sync-version': { regular: states[1]! } })

		// after the first failure, the older snapshot is followed by an empty last page
		responses.push(
			() => patchReply('regular', [], true),
			snapshot,
			() => patchReply('regular', [])
		)
		await sock.resyncAppState(['regular'], false)

		expect(requests.map(r => r.attrs.version)).toEqual(['2', '0', '1'])
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(2)
	})

	it('gives up when the server keeps repeating a snapshot', async () => {
		const { sock, requests, responses } = await setup()
		const { snapshot } = await makeLabelHistory()

		responses.push(...Array.from({ length: 12 }, () => snapshot))
		await sock.resyncAppState(['regular'], false)

		expect(requests.map(r => r.attrs.version)).toEqual(['0', '1', '0', '1'])
	})

	it('reports the saved value when a recovery stops at an older one', async () => {
		const { sock, state, ev, responses } = await setup()
		const { patches, snapshot } = await makeLabelHistory()
		const names: string[] = []
		ev.on('labels.edit', ({ name }) => names.push(name))

		responses.push(
			() => patchReply('regular', patches, true),
			() => patchReply('regular', [], true),
			snapshot
		)
		responses.push(() => patchReply('regular', [], true))
		await sock.resyncAppState(['regular'], false)
		ev.flush()

		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(2)
		expect(names.at(-1)).toBe('New')
		expect(names).not.toContain('Old')
	})

	it('encodes a change with the key that became active during the sync', async () => {
		const { sock, state, requests, responses } = await setup()
		const newKeyId = Buffer.from('newer-key').toString('base64')
		await state.keys.set({ 'app-state-sync-key': { [newKeyId]: { keyData: Buffer.alloc(32, 9) } } })

		responses.push(
			() => {
				state.creds.myAppStateKeyId = newKeyId
				return patchReply('regular', [])
			},
			() => ({ tag: 'collection', attrs: { name: 'regular', version: '1' }, content: [] })
		)
		await sock.addChatLabel('15555550101@s.whatsapp.net', '1')

		const patch = getBinaryNodeChild(requests.at(-1), 'patch')!
		const { keyId: used } = proto.SyncdPatch.decode(patch.content as Uint8Array)
		expect(Buffer.from(used!.id!).toString('base64')).toBe(newKeyId)
	})

	it('retries appPatch after a 409 conflict by resyncing and re-encoding', async () => {
		const { sock, state, requests, responses } = await setup()
		const jid = '15555550101@s.whatsapp.net'

		const remote = await encodeSyncdPatch(
			{
				type: 'regular',
				apiVersion: 3,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['label_edit', '1'],
				syncAction: { labelEditAction: { name: 'VIP', color: 1, deleted: false } }
			},
			keyId,
			newLTHashState(),
			async () => key
		)
		const remotePatch = { ...remote.patch, version: { version: remote.state.version } }

		responses.push(
			// 1st sync inside appPatch sees empty collection at v0
			() => patchReply('regular', [], false),
			// 1st patch upload gets 409 conflict because another device pushed v1
			() => ({
				tag: 'collection',
				attrs: { name: 'regular', type: 'error' },
				content: [{ tag: 'error', attrs: { code: '409', text: 'conflict' } }]
			}),
			// 2nd sync inside appPatch downloads remote v1
			() => patchReply('regular', [remotePatch], false),
			// 2nd patch upload at v1 succeeds
			() => ({ tag: 'collection', attrs: { name: 'regular', version: '2' }, content: [] })
		)

		await sock.addChatLabel(jid, '1')

		const uploads = requests.filter(r => !!getBinaryNodeChild(r, 'patch'))
		expect(uploads.map(r => r.attrs.version)).toEqual(['0', '1'])
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(2)
	})
})

describe('updateStatusAudience', () => {
	const { StatusDistributionMode } = proto.SyncActionValue.StatusPrivacyAction
	const audience = (...userJid: string[]) => ({
		mode: StatusDistributionMode.CUSTOM_LIST,
		customLists: [{ listId: 'close_friends', name: 'Close friends', isSelected: true, userJid }]
	})
	const remoteChange = async (...userJid: string[]) => {
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular_high',
				apiVersion: 7,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				index: ['status_privacy'],
				syncAction: { statusPrivacy: audience(...userJid) }
			},
			keyId,
			newLTHashState(),
			async () => key
		)
		return { ...patch, version: { version: state.version } }
	}

	const uploads = (requests: BinaryNode[]) => requests.filter(request => getBinaryNodeChild(request, 'patch'))

	it('saves nothing when the sync before the upload brings a change from another device', async () => {
		const { sock, ev, requests, responses } = await setup()
		const received: unknown[] = []
		ev.on('settings.update', update => received.push(update))
		const removedOnPhone = await remoteChange('1@lid')
		responses.push(() => patchReply('regular_high', [removedOnPhone]))

		await expect(sock.updateStatusAudience(audience('1@lid', '2@lid'))).rejects.toMatchObject({
			output: { statusCode: 409 }
		})
		expect(uploads(requests)).toEqual([])
		expect(received).toEqual([{ setting: 'statusPrivacy', value: expect.objectContaining(audience('1@lid')) }])

		// the caller now has the new value, so the next change goes through
		await sock.updateStatusAudience(audience('1@lid', '3@lid'))
		expect(uploads(requests)).toHaveLength(1)
	})

	it('accepts several changes in a row from this device', async () => {
		const { sock, requests } = await setup()
		await Promise.all([sock.updateStatusAudience(audience('1@lid')), sock.updateStatusAudience(audience('2@lid'))])
		expect(uploads(requests)).toHaveLength(2)
	})
})

describe('the key cache and app-state keys', () => {
	it('drops the keys after a sync, and a later patch costs one read as before', async () => {
		const reads: string[][] = []
		const silentLogger = DEFAULT_CONNECTION_CONFIG.logger.child({})
		silentLogger.level = 'silent'
		const { sock, state, responses } = await setup(keys =>
			addTransactionCapability(
				makeCacheableSignalKeyStore({
					...keys,
					get: async (type, ids) => {
						if (type === 'app-state-sync-key') reads.push(ids)
						return keys.get(type, ids)
					}
				}),
				silentLogger,
				{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
			)
		)
		const patches: proto.ISyncdPatch[] = []
		let last = newLTHashState()
		for (const pinned of [true, false, true]) {
			const { patch, state: next } = await encodeSyncdPatch(
				{
					type: 'regular_low',
					apiVersion: 5,
					operation: proto.SyncdMutation.SyncdOperation.SET,
					index: ['pin_v1', '15555550101@s.whatsapp.net'],
					syncAction: { pinAction: { pinned } }
				},
				keyId,
				last,
				async () => key
			)
			patches.push({ ...patch, version: { version: next.version } })
			last = next
		}

		await state.keys.set({ 'app-state-sync-version': { regular_low: { ...newLTHashState(), version: 0 } } })
		const readsPerPatch: number[] = []
		const snapshot = await makeEncryptedSnapshot([patches[0]!])
		responses.push(() => ({
			tag: 'collection',
			attrs: { name: 'regular_low', has_more_patches: 'false' },
			content: [{ tag: 'snapshot', attrs: {}, content: snapshot }]
		}))
		await sock.resyncAppState(['regular_low'], false)
		readsPerPatch.push(reads.splice(0).length)
		for (const patch of patches.slice(1)) {
			responses.push(() => patchReply('regular_low', [patch]))
			await sock.resyncAppState(['regular_low'], false)
			readsPerPatch.push(reads.splice(0).length)
		}

		const { regular_low } = await state.keys.get('app-state-sync-version', ['regular_low'])
		expect(regular_low?.version).toBe(3)
		// the same three calls as without dropping them: the other versions of a key are asked for every time
		expect(readsPerPatch).toEqual([1, 1, 1])

		await state.keys.get('app-state-sync-key', [keyId])
		expect(reads).toEqual([[keyId]])
	})
})
