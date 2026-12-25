import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { proto } from 'protococktail'
import type { BaileysEventMap, ChatModification, ChatMutation, LTHashState } from '../../Types'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

let socket: object
jest.unstable_mockModule('../../Socket/socket', () => ({ makeSocket: () => socket }))

const { makeChatsSocket } = await import('../../Socket/chats')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeEventBuffer } = await import('../../Utils/event-buffer')
const { chatModificationToAppPatch, decodePatches, encodeSyncdPatch, newLTHashState } =
	await import('../../Utils/chat-utils')
const { makeSession } = await import('../TestUtils/session')

const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const jid = '100000000000001@lid'
const lastMessages = [{ key: { remoteJid: jid, id: 'MSG1', fromMe: true }, messageTimestamp: 1700000000 }]

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})

const setup = async () => {
	const { state, clear } = await makeSession()
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({ test: 'archive-pin' })
	logger.level = 'silent'
	const ev = makeEventBuffer(logger)
	cleanup.push(() => ev.destroy(), clear)
	state.creds.me = { id: '15550000001:2@s.whatsapp.net', name: 'Test User' }
	state.creds.myAppStateKeyId = keyId
	await state.keys.set({ 'app-state-sync-key': { [keyId]: key } })

	const uploads: { version: number; patch: proto.SyncdPatch }[] = []
	let conflicts = 0
	/** a patch another device sends first: our upload conflicts, and the next sync brings it */
	let competing: proto.ISyncdPatch | undefined
	let pending: proto.ISyncdPatch | undefined
	let beforeCompeting: (() => Promise<void>) | undefined
	socket = {
		ev,
		authState: state,
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: (close: () => void) => cleanup.push(close),
		registerConnectionEndHandler: () => {},
		getMediaHost: () => undefined,
		signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
		query: async (iq: BinaryNode): Promise<BinaryNode> => {
			const collection = getBinaryNodeChild(getBinaryNodeChild(iq, 'sync'), 'collection')!
			const patch = getBinaryNodeChild(collection, 'patch')
			const content: BinaryNode[] = []
			if (!patch && pending && collection.attrs.name === 'regular_low') {
				await beforeCompeting?.()
				content.push({ tag: 'patch', attrs: {}, content: proto.SyncdPatch.encode(pending).finish() })
				pending = undefined
			}

			if (patch) {
				if (competing) {
					pending = competing
					competing = undefined
					throw new Boom('conflict', { data: 409 })
				}

				if (conflicts > 0) {
					conflicts--
					throw new Boom('conflict', { data: 409 })
				}

				uploads.push({
					version: +collection.attrs.version!,
					patch: proto.SyncdPatch.decode(patch.content as Uint8Array)
				})
			}

			const reply = {
				tag: 'collection',
				attrs: { name: collection.attrs.name!, has_more_patches: 'false' },
				content: [{ tag: 'patches', attrs: {}, content }]
			}
			return { tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [reply] }] }
		}
	}

	// updates of the chat, as the buffer hands them out
	const updates: BaileysEventMap['chats.update'] = []
	ev.on('chats.update', update => updates.push(...update))
	const sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, logger, emitOwnEvents: true })

	return {
		updates,
		uploads,
		state,
		conflictTimes: (times: number) => {
			conflicts = times
		},
		/** another device changes a chat while our next change is on its way */
		competeWith: async (mod: ChatModification, chat = jid) => {
			const change = chatModificationToAppPatch(mod, chat)
			const { patch } = await encodeSyncdPatch(change, keyId, newLTHashState(), async () => key)
			competing = { ...patch, version: { version: 1 } }
		},
		/** runs while the change of the other device is on its way to us */
		whileSyncing: (run: () => Promise<void>) => {
			beforeCompeting = run
		},
		appPatch: sock.appPatch,
		modify: async (mod: ChatModification) => {
			try {
				await sock.chatModify(mod, jid)
			} finally {
				ev.flush()
			}
		}
	}
}

/** reads a patch as another device does, which also checks all its MACs */
const receive = async ({ version, patch }: { version: number; patch: proto.SyncdPatch }, initial: LTHashState) => {
	const { state, mutationMap } = await decodePatches(
		'regular_low',
		[{ ...patch, version: { version: version + 1 } }],
		initial,
		async () => key,
		{},
		undefined,
		undefined,
		true
	)
	return { state, mutations: Object.values(mutationMap as Record<string, ChatMutation>) }
}

const changes = (mutations: ChatMutation[]) =>
	mutations.map(({ index, syncAction }) => [
		...index!,
		syncAction.value?.archiveChatAction?.archived ?? syncAction.value?.pinAction?.pinned
	])

describe('archiving and pinning', () => {
	it('archives and unpins in one patch that other devices accept', async () => {
		const { modify, uploads, updates, state } = await setup()

		await modify({ archive: true, lastMessages })

		expect(uploads).toHaveLength(1)
		const { state: received, mutations } = await receive(uploads[0]!, newLTHashState())
		expect(changes(mutations)).toEqual([
			['archive', jid, true],
			['pin_v1', jid, false]
		])
		expect(mutations[0]!.syncAction.version).toBe(3)
		expect(mutations[1]!.syncAction.version).toBe(5)
		expect(mutations[0]!.syncAction.value?.timestamp).toEqual(mutations[1]!.syncAction.value?.timestamp)

		const saved = (await state.keys.get('app-state-sync-version', ['regular_low'])).regular_low!
		expect(saved.version).toBe(1)
		expect(Buffer.from(saved.hash)).toEqual(Buffer.from(received.hash))
		expect(Object.assign({}, ...updates)).toEqual({ id: jid, archived: true, pinned: null })
	})

	it('sends only the archive change when it unarchives', async () => {
		const { modify, uploads } = await setup()

		await modify({ archive: false, lastMessages })

		const { mutations } = await receive(uploads[0]!, newLTHashState())
		expect(changes(mutations)).toEqual([['archive', jid, false]])
	})

	it('unarchives a chat it pins', async () => {
		const { modify, uploads, updates } = await setup()

		await modify({ pin: true, lastMessages })

		const { mutations } = await receive(uploads[0]!, newLTHashState())
		expect(changes(mutations)).toEqual([
			['pin_v1', jid, true],
			['archive', jid, false]
		])
		expect(mutations[1]!.syncAction.value?.archiveChatAction?.messageRange?.messages).toHaveLength(1)
		expect(Object.assign({}, ...updates)).toMatchObject({ id: jid, archived: false, pinned: expect.any(Number) })
	})

	it('unarchives a chat it pins without messages too, and never adds the archive change to an unpin', async () => {
		const { modify, uploads } = await setup()

		await modify({ pin: true })
		await modify({ pin: false, lastMessages })

		const first = await receive(uploads[0]!, newLTHashState())
		const second = await receive(uploads[1]!, first.state)
		expect(changes(first.mutations)).toEqual([
			['pin_v1', jid, true],
			['archive', jid, false]
		])
		expect(changes(second.mutations)).toEqual([['pin_v1', jid, false]])
	})

	it('sends both changes again after a conflict, and saves nothing when it gives up', async () => {
		const { modify, uploads, state, updates, conflictTimes } = await setup()
		conflictTimes(2)

		await modify({ archive: true, lastMessages })
		expect(uploads.map(({ version, patch }) => [version, patch.mutations.length])).toEqual([[0, 2]])

		conflictTimes(3)
		updates.length = 0
		await expect(modify({ pin: true, lastMessages })).rejects.toMatchObject({ output: { statusCode: 409 } })
		expect(uploads).toHaveLength(1)
		expect(updates).toEqual([])
		expect((await state.keys.get('app-state-sync-version', ['regular_low'])).regular_low?.version).toBe(1)
	})

	it.each<[string, ChatModification, ChatModification]>([
		['archive', { archive: true, lastMessages }, { archive: false, lastMessages }],
		['archive, which also unpins,', { archive: true, lastMessages }, { pin: true }],
		['pin', { pin: true }, { archive: true, lastMessages }]
	])('does not send an %s again over a newer change to the same chat', async (_, own, other) => {
		const { modify, uploads, updates, competeWith } = await setup()
		await competeWith(other)

		await expect(modify(own)).rejects.toMatchObject({ output: { statusCode: 409 } })
		expect(uploads).toHaveLength(0)
		expect(updates).toMatchObject('archive' in other ? [{ archived: other.archive }] : [{ pinned: expect.any(Number) }])
		// the next call starts from the new state
		await modify(own)
		expect(uploads.map(({ version }) => version)).toEqual([1])
	})

	it('keeps the conflict of a chat while a change to another collection finishes', async () => {
		const { modify, appPatch, uploads, competeWith, whileSyncing } = await setup()
		await competeWith({ archive: false, lastMessages })
		whileSyncing(() => appPatch(chatModificationToAppPatch({ mute: null }, jid)))

		await expect(modify({ archive: true, lastMessages })).rejects.toMatchObject({ output: { statusCode: 409 } })
		// the mute only
		expect(uploads.map(({ patch }) => patch.mutations.length)).toEqual([1])
	})

	it('sends the change again when another device changed a different chat', async () => {
		const { modify, uploads, competeWith } = await setup()
		await competeWith({ pin: true }, '100000000000009@lid')

		await modify({ archive: true, lastMessages })
		expect(uploads.map(({ version, patch }) => [version, patch.mutations.length])).toEqual([[1, 2]])
	})

	it('reads the last message of a very long list', () => {
		const message = lastMessages[0]!
		const long = Array.from({ length: 300_000 }, () => message)
		const [change] = [chatModificationToAppPatch({ archive: true, lastMessages: long }, jid)].flat()

		expect(change!.syncAction.archiveChatAction?.messageRange?.lastMessageTimestamp).toBe(1700000000)
	})

	it('takes one change in appPatch, because its guards check only that one', async () => {
		const { appPatch, uploads } = await setup()
		const change = chatModificationToAppPatch({ pin: false }, jid)

		await expect(appPatch([change, change] as never)).rejects.toThrow()
		await appPatch(change)
		expect(uploads.map(({ patch }) => patch.mutations.length)).toEqual([1])
	})

	it('refuses changes to different collections in one patch', async () => {
		const change = {
			apiVersion: 5,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['pin_v1', jid],
			syncAction: {}
		}
		const encode = (...types: ('regular' | 'regular_low')[]) =>
			encodeSyncdPatch(
				types.map(type => ({ ...change, type })),
				keyId,
				newLTHashState(),
				async () => key
			)

		await expect(encode('regular_low', 'regular')).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(encode()).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})
