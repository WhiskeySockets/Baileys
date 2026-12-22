import { jest } from '@jest/globals'
import { createCipheriv } from 'crypto'
import { EventEmitter } from 'events'
import { proto } from 'protococktail'
import type {
	BusinessAgentUpdate,
	ChatAssignmentUpdate,
	ChatMutation,
	LTHashState,
	SignalDataSet,
	WAPatchCreate
} from '../../Types'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

let socket: object
jest.unstable_mockModule('../../Socket/socket', () => ({ makeSocket: () => socket }))

const { makeChatsSocket } = await import('../../Socket/chats')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeEventBuffer } = await import('../../Utils/event-buffer')
const { decodeSyncdMutations, encodeSyncdPatch, newLTHashState, processSyncAction } =
	await import('../../Utils/chat-utils')
const { applyAppStatePage } = await import('../../Utils/app-state')
const { hmacSign } = await import('../../Utils/crypto')
const { getMediaKeys } = await import('../../Utils/messages-media')
const { makeSession } = await import('../TestUtils/session')

const keyId = Buffer.from('fixture').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const me = { id: 'shop:2@s.whatsapp.net', name: 'Store' }
const pn = 'peer@s.whatsapp.net'
const lid = 'alias@lid'
const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation
const agent = (id: string, deviceId?: number, isDeleted = false): WAPatchCreate => ({
	type: 'regular',
	apiVersion: 7,
	operation: SET,
	index: ['deviceAgent', id],
	syncAction: { agentAction: { name: id, deviceId, isDeleted } }
})
const assign = (deviceAgentId?: string, jid = lid): WAPatchCreate => ({
	type: 'regular',
	apiVersion: 7,
	operation: SET,
	index: ['agentChatAssignment', jid],
	syncAction: { chatAssignment: { deviceAgentId } }
})

async function encode(actions: WAPatchCreate[], initial = newLTHashState()) {
	let state = initial
	const patches: proto.ISyncdPatch[] = []
	for (const action of actions) {
		const next = await encodeSyncdPatch(action, keyId, state, async () => key)
		state = next.state
		patches.push({ ...next.patch, version: { version: state.version } })
	}

	return { patches, state }
}

/** A page whose snapshot holds the records of `patches`, served as an encrypted external blob */
async function snapshotPage(patches: proto.ISyncdPatch[]) {
	const { version, keyId, snapshotMac: mac } = patches.at(-1)!
	const records = patches.flatMap(({ mutations }) => mutations?.flatMap(m => (m.record ? [m.record] : [])) ?? [])
	const mediaKey = Buffer.alloc(32, 9)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'md-app-state')
	const plain = proto.SyncdSnapshot.encode({ version, keyId, mac, records }).finish()
	const cipher = createCipheriv('aes-256-cbc', cipherKey!, iv!)
	const enc = Buffer.concat([cipher.update(plain), cipher.final()])
	const body = Buffer.concat([enc, hmacSign(Buffer.concat([iv!, enc]), macKey!).subarray(0, 10)])
	jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array(body)))
	cleanup.push(() => {
		jest.restoreAllMocks()
	})
	return { patches: [], snapshot: proto.ExternalBlobReference.encode({ mediaKey, directPath: '/snapshot' }).finish() }
}

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})

async function setup(options: { legacy?: LTHashState; strip?: boolean; emitOwn?: boolean } = {}) {
	const { state, clear } = await makeSession()
	const mapping = { known: true, fails: false }
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({ test: 'chat-assignment' })
	logger.level = 'silent'
	const ev = makeEventBuffer(logger)
	cleanup.push(() => ev.destroy(), clear)
	state.creds.me = me
	state.creds.myAppStateKeyId = keyId
	await state.keys.set({
		'app-state-sync-key': { [keyId]: key },
		'app-state-sync-version': { regular: options.legacy ?? newLTHashState() }
	})
	const save = state.keys.set.bind(state.keys)
	state.keys.set = async (data: SignalDataSet) => {
		expect(Object.keys(data)).toEqual(['app-state-sync-version'])
		const regular = data['app-state-sync-version']?.regular
		if (options.strip && regular) {
			const { hash, indexValueMap, version } = regular
			return save({ 'app-state-sync-version': { regular: { hash, indexValueMap, version } } })
		}

		return save(data)
	}

	const requests: BinaryNode[] = []
	const outgoing: proto.SyncdPatch[] = []
	const pages: { patches: proto.ISyncdPatch[]; more?: boolean; snapshot?: Uint8Array }[] = []
	const events: (BusinessAgentUpdate | ChatAssignmentUpdate)[] = []
	ev.on('agent.update', update => events.push(update))
	ev.on('chat-assignment.update', update => events.push(update))
	socket = {
		ev,
		authState: state,
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: (close: () => void) => cleanup.push(close),
		registerConnectionEndHandler: () => {},
		getMediaHost: () => undefined,
		signalRepository: {
			lidMapping: {
				getLIDForPN: async (jid: string) => (mapping.known && jid === pn ? lid : null),
				getPNForLID: async (jid: string) => {
					if (mapping.fails) throw new Error('store offline')
					return mapping.known && jid === lid ? 'peer:0@s.whatsapp.net' : null
				}
			}
		},
		query: async (iq: BinaryNode) => {
			const collection = getBinaryNodeChild(getBinaryNodeChild(iq, 'sync'), 'collection')
			if (collection?.attrs.name !== 'regular') throw new Error('unexpected IQ')
			const sent = getBinaryNodeChild(collection, 'patch')
			if (sent) outgoing.push(proto.SyncdPatch.decode(sent.content as Uint8Array))
			else requests.push(collection)
			const page = sent ? undefined : pages.shift()
			return {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'sync',
						attrs: {},
						content: [
							{
								tag: 'collection',
								attrs: { name: 'regular', has_more_patches: String(!!page?.more) },
								content: [
									...(page?.snapshot ? [{ tag: 'snapshot', attrs: {}, content: page.snapshot }] : []),
									...(page?.patches ?? []).map(patch => ({
										tag: 'patch',
										attrs: {},
										content: proto.SyncdPatch.encode(patch).finish()
									}))
								]
							}
						]
					}
				]
			}
		}
	}
	const sock = makeChatsSocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger,
		emitOwnEvents: options.emitOwn ?? true
	})
	const sync = async (...actions: WAPatchCreate[]) => {
		const current = (await state.keys.get('app-state-sync-version', ['regular'])).regular
		pages.push(await encode(actions, current))
		await sock.resyncAppState(['regular'], false)
		ev.flush()
	}

	return { sock, state, events, requests, outgoing, pages, sync, ev, mapping }
}

describe('WhatsApp Business assignments', () => {
	it('keeps orphans across pages, resolves both addresses and buffers every transfer in order', async () => {
		const { sock, events, sync } = await setup()
		await sync(assign('desk'))
		expect(await sock.getChatAssignment(pn)).toBeUndefined()
		expect(events).toEqual([])
		await sync(agent('desk', 2), agent('primary', 0), assign('primary', pn), assign('desk'))
		const [desk, primary] = await sock.getAgents()
		expect(desk).toEqual({ id: 'desk', name: 'desk', deviceId: 2, deleted: false, isMe: true })
		expect(primary).toMatchObject({ name: 'Store', deviceId: 0, isMe: false })
		expect(await sock.getChatAssignment(pn)).toEqual(desk)
		expect(await sock.getChatAssignment(lid)).toEqual(desk)
		expect(await sock.getAssignedChats('primary')).toEqual([])
		expect(await sock.getAssignedChats('desk')).toEqual([lid])
		expect(events).toEqual([
			{ ...desk, removed: false },
			{ jid: lid, agentId: 'desk' },
			{ ...primary, removed: false },
			{ jid: pn, agentId: 'primary' },
			{ jid: lid, agentId: 'desk' }
		])
	})

	it('ignores malformed SETs and assignment REMOVE, but processes agent deletion and REMOVE', async () => {
		const { sock, events, sync } = await setup()
		await sync(agent('desk'), assign('desk'), { ...assign('ignored'), operation: REMOVE })
		expect(await sock.getChatAssignment(pn)).toMatchObject({ id: 'desk', deviceId: -1 })
		events.length = 0
		await sync({ ...assign(), syncAction: {} }, { ...agent('desk'), syncAction: {} }, assign('bad', 'invalid'))
		expect(events).toEqual([])
		expect(await sock.getChatAssignment(pn)).toMatchObject({ id: 'desk' })
		await sync(agent('desk', 2, true))
		expect(await sock.getAgents()).toEqual([expect.objectContaining({ deleted: true })])
		await sync({ ...agent('desk'), operation: REMOVE, syncAction: {} })
		expect(await sock.getAgents()).toEqual([])
		expect(events.at(-1)).toMatchObject({ id: 'desk', removed: true })
	})

	it.each(['', undefined])('clears a known or pending assignment with %p', async id => {
		const { sock, events, sync } = await setup()
		await sync(agent('a'), assign('a'), assign(id, pn))
		expect(await sock.getChatAssignment(lid)).toBeUndefined()
		expect(events.at(-1)).toEqual({ jid: pn, agentId: '' })
		await sync(assign('pending'), assign(id), agent('pending'))
		expect(await sock.getAssignedChats('pending')).toEqual([])
	})

	it.each([false, true])(
		'rebuilds an already synced store once, even when it strips optional fields (%p)',
		async strip => {
			const { state: legacy, patches } = await encode([agent('a', 2), assign('a')])
			const { sock, requests, pages, events } = await setup({ legacy, strip })
			pages.push({ patches: patches.slice(0, 1), more: true }, { patches: patches.slice(1) })
			const [agents, assigned, chats] = await Promise.all([
				sock.getAgents(),
				sock.getChatAssignment(pn),
				sock.getAssignedChats('a')
			])
			expect(agents[0]).toMatchObject({ id: 'a' })
			expect(assigned).toEqual(agents[0])
			expect(chats).toEqual([lid])
			expect(requests.map(req => req.attrs.version)).toEqual(['0', '1'])
			expect(requests[0]?.attrs.return_snapshot).toBe('true')
			expect(events).toEqual([])
			await sock.resyncAppState(['regular'], false)
			expect(requests.at(-1)?.attrs).toMatchObject({ version: '2', return_snapshot: 'false' })
			expect(await sock.getAssignedChats('a')).toEqual([lid])
			expect(requests).toHaveLength(3)
		}
	)

	it('ignores mutations without a record', async () => {
		const { sock, state, pages, events, ev } = await setup()
		const { patches } = await encode([agent('a', 2)])
		const mutations = [{ operation: proto.SyncdMutation.SyncdOperation.SET }, ...patches[0]!.mutations!]
		pages.push({ patches: [{ ...patches[0], mutations }] })
		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(1)
		expect(events).toEqual([expect.objectContaining({ id: 'a' })])
	})

	it('leaves MAC checks of normal syncs to appStateMacVerification', async () => {
		const { sock, state, pages, events, ev } = await setup()
		const { patches } = await encode([agent('a', 2)])
		pages.push({ patches: [{ ...patches[0], patchMac: Buffer.alloc(32) }] })
		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(1)
		expect(events).toHaveLength(1)
	})

	it('keeps the pages of a normal sync that fails later, and rebuilds on the next lookup', async () => {
		const { sock, state, pages, events, requests, ev } = await setup()
		const { patches } = await encode([agent('a', 2), assign('a')])
		// a page that claims more but does not advance fails the sync
		pages.push({ patches: patches.slice(0, 1), more: true }, { patches: [], more: true }, { patches: [], more: true })
		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(1)
		expect(events).toEqual([expect.objectContaining({ id: 'a' })])

		requests.length = 0
		pages.length = 0
		pages.push({ patches })
		expect(await sock.getAssignedChats('a')).toEqual([lid])
		expect(requests.map(req => req.attrs.version)).toEqual(['0'])
	})

	it('uses the latest change once the two addresses of a chat are linked', async () => {
		const { sock, pages, mapping } = await setup()
		mapping.known = false
		pages.push({ patches: (await encode([agent('a', 2), agent('b', 3)])).patches })
		await sock.resyncAppState(['regular'], false)

		await sock.assignChat(pn, 'a')
		await sock.assignChat(lid, 'b')
		mapping.known = true
		expect((await sock.getChatAssignment(pn))?.id).toBe('b')
		expect((await sock.getChatAssignment(lid))?.id).toBe('b')
		expect(await sock.getAssignedChats('a')).toEqual([])
		expect(await sock.getAssignedChats('b')).toEqual([lid])
	})

	it('matches the device address the mapping store returns for a LID', async () => {
		const { sock, pages, mapping } = await setup()
		mapping.known = false
		pages.push({ patches: (await encode([agent('a', 2), agent('b', 3)])).patches })
		await sock.resyncAppState(['regular'], false)

		await sock.assignChat(lid, 'b')
		await sock.assignChat(pn, 'a')
		mapping.known = true
		expect((await sock.getChatAssignment(lid))?.id).toBe('a')
		expect(await sock.getAssignedChats('b')).toEqual([])
		expect(await sock.getAssignedChats('a')).toEqual([pn])
	})

	it('keeps an unassignment made before the two addresses of a chat are linked', async () => {
		const { sock, pages, mapping } = await setup()
		mapping.known = false
		pages.push({ patches: (await encode([agent('a', 2)])).patches })
		await sock.resyncAppState(['regular'], false)

		await sock.assignChat(pn, 'a')
		await sock.unassignChat(lid)
		mapping.known = true
		expect(await sock.getChatAssignment(pn)).toBeUndefined()
		expect(await sock.getAssignedChats('a')).toEqual([])
	})

	it('reports saved changes when the snapshot replacing them cannot be saved', async () => {
		const { sock, state, pages, events, ev } = await setup()
		const { patches } = await encode([agent('a', 2)])
		const replacement = await snapshotPage(patches)
		// the second page does not advance, so the retry asks for a snapshot
		pages.push({ patches, more: true }, { patches: [], more: true }, replacement, replacement, replacement)
		const save = state.keys.set
		let saves = 0
		state.keys.set = async data => {
			if (saves++) throw new Error('disk full')
			return save(data)
		}

		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect(saves).toBeGreaterThan(1)
		expect(events).toEqual([expect.objectContaining({ id: 'a' })])
	})

	it.each([0, 1])('keeps and reports saved pages when a recovery stops behind them (starting at %s)', async start => {
		const { sock, state, pages, events, ev, sync } = await setup()
		const first = await encode([agent('a', 2)])
		const second = await encode([agent('b', 3)], first.state)
		if (start) await sync(agent('a', 2))
		events.length = 0
		// the page after the snapshot never advances
		const behind = { ...(await snapshotPage(first.patches)), more: true }
		const stuck = { patches: [], more: true }
		pages.push(...(start ? [] : [{ ...first, more: true }]), { ...second, more: true }, stuck, behind, stuck)

		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect(events.map(event => 'id' in event && event.id)).toEqual(start ? ['b'] : ['a', 'b'])
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular?.version).toBe(2)
		expect(pages).toEqual([])
	})

	it('reports changes once when a snapshot replaces saved pages', async () => {
		const { sock, pages, events, ev } = await setup()
		const { patches } = await encode([agent('a', 2)])
		pages.push({ patches, more: true }, { patches: [], more: true }, await snapshotPage(patches))
		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect(events).toEqual([expect.objectContaining({ id: 'a' })])
		expect((await sock.getAgents()).map(({ id }) => id)).toEqual(['a'])
	})

	it.each([false, true])('reports what a replacement snapshot no longer has (failing lookup: %s)', async fails => {
		const { sock, pages, events, ev, sync, mapping } = await setup()
		await sync(agent('a', 2), agent('b', 3), assign('a'))
		events.length = 0
		// the saved page removes the agent, which the snapshot cannot repeat
		const { patches } = await encode(
			[{ ...agent('a', 2), operation: REMOVE }],
			(await encode([agent('a', 2), agent('b', 3), assign('a')])).state
		)
		const kept = await encode([agent('b', 3), agent('b', 3), agent('b', 3), agent('b', 3)])
		pages.push({ patches, more: true }, { patches: [], more: true }, await snapshotPage(kept.patches))
		mapping.fails = fails
		await sock.resyncAppState(['regular'], false)
		ev.flush()
		expect(events).toEqual([
			{ jid: lid, agentId: '' },
			expect.objectContaining({ id: 'a', removed: true }),
			expect.objectContaining({ id: 'b', removed: false })
		])
		expect((await sock.getAgents()).map(({ id }) => id)).toEqual(['b'])
	})

	it('does not report removals that later pages of a rebuild undo', async () => {
		const { patches, state: full } = await encode([agent('b', 3), agent('a', 2), assign('a')])
		const partial = { agents: [{ id: 'a', name: 'a', deviceId: 2, deleted: false }], chats: { [lid]: 'a' } }
		const { sock, pages, events, ev } = await setup({
			legacy: { ...full, chatAssignments: { ...partial, complete: false } }
		})
		// the snapshot predates the saved version, and the next page catches up
		pages.push({ ...(await snapshotPage(patches.slice(0, 1))), more: true }, { patches: patches.slice(1) })
		expect((await sock.getChatAssignment(lid))?.id).toBe('a')
		ev.flush()
		expect(events).toEqual([])
	})

	it('rebuilds before an assignment made immediately after upgrade', async () => {
		const { state: legacy, patches } = await encode([agent('a', 2)])
		const { sock, pages, requests, events, ev } = await setup({ legacy })
		pages.push({ patches })
		await sock.assignChat(pn, 'a')
		ev.flush()
		expect(events).toEqual([{ jid: lid, agentId: 'a' }])
		expect(await sock.getChatAssignment(pn)).toMatchObject({ id: 'a' })
		expect(requests.map(req => req.attrs.version)).toEqual(['0'])
	})

	it('only emits new changes when a rebuild page also includes historical records', async () => {
		const { state: legacy, patches } = await encode([agent('a', 2)])
		const latest = await encode([assign('a')], legacy)
		const { sock, pages, events } = await setup({ legacy })
		pages.push({ patches: [...patches, ...latest.patches] })
		expect(await sock.getAssignedChats('a')).toEqual([lid])
		expect(events).toEqual([{ jid: lid, agentId: 'a' }])
	})

	it('rejects an incomplete or unauthenticated bootstrap without replacing the stored version', async () => {
		const { state: legacy, patches } = await encode([agent('a', 2)])
		const { sock, pages, state } = await setup({ legacy })
		const broken = { ...patches[0], patchMac: Buffer.alloc(32) }
		pages.push({ patches: [broken] }, { patches: [broken] })
		await expect(sock.getAgents()).rejects.toMatchObject({ output: { statusCode: 409 } })
		await expect(sock.getChatAssignment(pn)).rejects.toThrow('not synchronized')
		expect((await state.keys.get('app-state-sync-version', ['regular'])).regular).toEqual(legacy)
		pages.push({ patches })
		expect(await sock.getAgents()).toHaveLength(1)
	})

	it.each([true, false])(
		'sends exact authenticated SETs, including the empty protobuf field, with emitOwnEvents=%p',
		async emitOwn => {
			const { sock, sync, events, outgoing, ev } = await setup({ emitOwn })
			await sync(agent('a', 2))
			const [desk] = await sock.getAgents()
			if (!desk) throw new Error('missing agent')
			events.length = 0
			await sock.assignChat(pn, desk)
			expect(await sock.getAssignedChats(desk)).toEqual([lid])
			await sock.unassignChat(pn)
			expect(await sock.getChatAssignment(pn)).toBeUndefined()
			// the buffer's own timer may already have flushed on a slow machine
			ev.flush()
			expect(events).toEqual(
				emitOwn
					? [
							{ jid: lid, agentId: 'a' },
							{ jid: lid, agentId: '' }
						]
					: []
			)
			const decoded: ChatMutation[] = []
			for (const patch of outgoing) {
				await decodeSyncdMutations(
					patch.mutations,
					newLTHashState(),
					async () => key,
					m => decoded.push(m),
					true
				)
			}

			expect(decoded).toHaveLength(2)
			for (const [i, mutation] of decoded.entries()) {
				const deviceAgentId = i === 0 ? 'a' : ''
				expect(mutation).toMatchObject({
					index: ['agentChatAssignment', lid],
					operation: SET,
					syncAction: { version: 7, value: { chatAssignment: { deviceAgentId } } }
				})
				expect(Object.prototype.hasOwnProperty.call(mutation.syncAction.value?.chatAssignment, 'deviceAgentId')).toBe(
					true
				)
			}

			await expect(sock.assignChat(lid, '')).rejects.toThrow('Missing business agent ID')
		}
	)

	it('reads a verified snapshot and handles REMOVE on the standalone sync action path', async () => {
		const { patches } = await encode([agent('desk', 2)])
		const patch = patches[0]
		if (!patch) throw new Error('missing fixture patch')
		const snapshot = {
			version: patch.version,
			keyId: patch.keyId,
			mac: patch.snapshotMac,
			records: patch.mutations?.flatMap(m => (m.record ? [m.record] : []))
		}
		const result = await applyAppStatePage(
			'regular',
			{ snapshot, patches: [] },
			newLTHashState(),
			async () => ({ [keyId]: key }),
			{},
			undefined,
			{ patch: true, snapshot: true },
			1
		)
		const { ev, events } = await setup()
		for (const action of result.assignments) {
			processSyncAction(action, ev, me)
			processSyncAction({ ...action, operation: REMOVE }, ev, me)
		}

		expect(events).toEqual([expect.objectContaining({ removed: false }), expect.objectContaining({ removed: true })])
	})
})
