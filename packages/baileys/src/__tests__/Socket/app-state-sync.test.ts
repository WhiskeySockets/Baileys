import { jest } from '@jest/globals'
import { AppStateBatch } from 'baileys-core'
import { createCipheriv } from 'crypto'
import { EventEmitter } from 'events'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { proto } from 'protococktail'
import type { ChatMutation, SocketConfig, WAPatchCreate, WAPatchName } from '../../Types'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

let socket: object
jest.unstable_mockModule('../../Socket/socket', () => ({ makeSocket: () => socket }))
/** runs whenever the library lets the event loop go on */
let onTurn: (() => unknown) | undefined
const mapYielding = { ...(await import('../../Utils/map-yielding')) }
jest.unstable_mockModule('../../Utils/map-yielding', () => ({
	...mapYielding,
	nextTurn: async () => {
		await onTurn?.()
		await mapYielding.nextTurn()
	}
}))

const { makeChatsSocket } = await import('../../Socket/chats')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeEventBuffer } = await import('../../Utils/event-buffer')
const { decodeSyncdMutations, encodeSyncdPatch, newLTHashState, chatModificationToAppPatch, processSyncAction } =
	await import('../../Utils/chat-utils')
const { registerAppStateKeyRequester } = await import('../../Utils/app-state')
const { hmacSign } = await import('../../Utils/crypto')
const { makeServerProps } = await import('../../Utils/server-props')
const { getMediaKeys } = await import('../../Utils/messages-media')
const { makeSession } = await import('../TestUtils/session')

const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const me = { id: '15550000001:2@s.whatsapp.net', name: 'Test User' }

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
	onTurn = undefined
	for (const close of cleanup.splice(0)) await close()
})

async function setup(config: Partial<SocketConfig> = {}) {
	const { state, clear } = await makeSession()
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

	const connectionEnd: Array<() => void> = []
	const pair = { pn: '123@s.whatsapp.net', lid: '7@lid' }
	const getLIDsForPNs = jest.fn(async (pns: string[], options: { useUSync: boolean }) => {
		expect(options.useUSync).toBe(false)
		return [pair, { pn: 'shop@s.whatsapp.net', lid: 'alias:0@lid' }].filter(({ pn }) => pns.includes(pn))
	})
	const getPNsForLIDs = jest.fn(async () => [pair])
	socket = {
		sendNode: async () => {},
		onUnexpectedError: () => {},
		serverProps: makeServerProps(state.creds),
		ev,
		authState: state,
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: (close: () => void) => cleanup.push(close),
		registerConnectionEndHandler: (close: () => void) => connectionEnd.push(close),
		getMediaHost: () => undefined,
		signalRepository: {
			lidMapping: {
				getLIDForPN: async (pn: string) => (pn === 'shop@s.whatsapp.net' ? 'alias:0@lid' : null),
				getLIDsForPNs,
				getPNsForLIDs,
				getPNForLID: async () => null
			}
		},
		query: async (iq: BinaryNode) => {
			if (iq.attrs.xmlns === 'abt') {
				const prop = { tag: 'prop', attrs: { config_code: '24941', config_value: '1' } }
				return { tag: 'iq', attrs: {}, content: [{ tag: 'props', attrs: {}, content: [prop] }] }
			}

			if (iq.attrs.xmlns !== 'w:sync:app:state') return { tag: 'iq', attrs: {} }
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
		emitOwnEvents: true,
		...config
	})

	return { sock, state, ev, requests, responses, connectionEnd, getLIDsForPNs, getPNsForLIDs }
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

it('logs only what the error says when the key of a page can not be read', async () => {
	const lines: string[] = []
	const logger = P({ level: 'trace' }, { write: line => void lines.push(line) })
	const { sock, state, responses } = await setup({ logger })
	const { patch, state: next } = await encodeSyncdPatch(
		{
			type: 'regular_low',
			apiVersion: 5,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['pin_v1', '15555550101@s.whatsapp.net'],
			syncAction: { pinAction: { pinned: true } }
		},
		keyId,
		newLTHashState(),
		async () => key
	)
	const { get } = state.keys
	state.keys.get = async (type, ids) => {
		if (type !== 'app-state-sync-key') return get(type, ids)
		throw Object.assign(new Error('cache is down'), { command: 'what it was told to save' })
	}

	const page = () => patchReply('regular_low', [{ ...patch, version: { version: next.version } }])
	responses.push(page, page)
	await sock.resyncAppState(['regular_low'], false)
	const [warning] = lines.map(line => JSON.parse(line)).filter(({ msg }) => msg === 'app-state page failed')
	expect(warning).toMatchObject({ err: { message: 'cache is down' }, name: 'regular_low' })
	expect(lines.join()).not.toContain('what it was told to save')
})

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

	describe('while the event loop goes on between the steps of a snapshot', () => {
		const PINNED = '15555550101@s.whatsapp.net'
		const OTHER = '15555550102@s.whatsapp.net'
		const pin = (jid: string, pinned = true): WAPatchCreate => ({
			type: 'regular_low',
			apiVersion: 5,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['pin_v1', jid],
			syncAction: { pinAction: { pinned }, timestamp: 1_700_000_000_000 }
		})

		/** One pinned chat, and others that are not */
		const makeSnapshot = async (records: number) => {
			const others = Array.from({ length: records - 1 }, (_, i) => pin(`${15556000000 + i}@s.whatsapp.net`, false))
			const { patch, state } = await encodeSyncdPatch(
				[pin(PINNED), ...others],
				keyId,
				newLTHashState(),
				async () => key
			)
			return { state, patch: { ...patch, version: { version: state.version } } }
		}

		let long: ReturnType<typeof makeSnapshot> | undefined

		/** A server with a snapshot. Runs `action` in one of the pauses, and closes the store with the connection */
		const start = async (
			pause: number,
			action: (test: Awaited<ReturnType<typeof setup>>) => unknown,
			snapshot = (long ??= makeSnapshot(1000))
		) => {
			const test = await setup()
			const { state, ev, responses } = test
			const { patch, state: synced } = await snapshot
			const content = await makeEncryptedSnapshot([patch])
			const answer = ({ attrs }: BinaryNode): BinaryNode => ({
				tag: 'collection',
				attrs: { name: 'regular_low', has_more_patches: 'false' },
				content: attrs.return_snapshot === 'true' ? [{ tag: 'snapshot', attrs: {}, content }] : []
			})
			responses.push(answer, answer, answer, answer)

			const { get, set } = state.keys
			let isStoreOpen = true
			let pauses = 0
			const late: string[] = []
			state.keys.get = async (type, ids) => {
				if (!isStoreOpen) late.push(`get ${type}`)
				return get(type, ids)
			}

			state.keys.set = async data => {
				if (!isStoreOpen) late.push(`set ${Object.keys(data).join()}`)
				return set(data)
			}

			const pinned: (string | null | undefined)[] = []
			ev.on('chats.update', chats => pinned.push(...chats.filter(chat => chat.pinned).map(({ id }) => id)))
			onTurn = () => (++pauses === pause ? action(test) : undefined)
			const connection = (isOpen: boolean) => {
				isStoreOpen = isOpen
				;(test.sock.ws as unknown as { isOpen: boolean }).isOpen = isOpen
				if (!isOpen) for (const close of test.connectionEnd) close()
			}

			return {
				...test,
				synced,
				late,
				pinned,
				connection,
				pauses: () => pauses,
				sync: () => test.sock.resyncAppState(['regular_low'], false),
				saved: async () => (await get('app-state-sync-version', ['regular_low'])).regular_low
			}
		}

		it('pauses twice for a long snapshot and not at all without one', async () => {
			const { sync, saved, synced, pauses, pinned, ev } = await start(0, () => {})
			await sync()
			ev.flush()
			expect(pauses()).toBe(2)
			expect(await saved()).toEqual(synced)
			expect(pinned).toEqual([PINNED])
			await sync()
			expect(pauses()).toBe(2)
		})

		it('reads a shorter snapshot in one go', async () => {
			const { sync, saved, synced, pauses, pinned, ev } = await start(0, () => {}, makeSnapshot(999))
			await sync()
			ev.flush()
			expect(pauses()).toBe(0)
			expect(await saved()).toEqual(synced)
			expect(pinned).toEqual([PINNED])
		})

		it('keeps nothing in WASM memory during a pause', async () => {
			const taken = jest.spyOn(AppStateBatch.prototype, 'addedMacs')
			const freed = jest.spyOn(AppStateBatch.prototype, 'free')
			cleanup.push(() => (taken.mockRestore(), freed.mockRestore()))
			const { sync } = await start(0, () => {})
			const batches: number[][] = []
			onTurn = () => batches.push([taken.mock.calls.length, freed.mock.calls.length])
			await sync()
			expect(batches).toEqual([
				[0, 0],
				[1, 1]
			])
		})

		it('reads the snapshots of accounts that log in together one after another', async () => {
			const accounts = [await start(0, () => {}), await start(0, () => {}), await start(0, () => {})]
			const taken = jest.spyOn(AppStateBatch.prototype, 'addedMacs')
			cleanup.push(() => taken.mockRestore())
			const batches: number[] = []
			onTurn = () => batches.push(taken.mock.calls.length)

			await Promise.all(accounts.map(({ sync }) => sync()))
			// a turn before and one after each snapshot
			expect(batches).toEqual([0, 1, 1, 2, 2, 3])
			for (const { saved, synced } of accounts) expect(await saved()).toEqual(synced)
		})

		it('does no more work for a connection that closed while it waited', async () => {
			const process = jest.spyOn(AppStateBatch.prototype, 'addedMacs')
			const decode = jest.spyOn(proto.SyncActionData, 'decode')
			cleanup.push(() => (process.mockRestore(), decode.mockRestore()))
			const work: number[][] = []
			for (const pause of [1, 2]) {
				const test = await start(pause, () => test.connection(false))
				process.mockClear()
				decode.mockClear()
				await test.sync()
				expect(await test.saved()).toBeUndefined()
				work.push([process.mock.calls.length, decode.mock.calls.length])
			}

			expect(work).toEqual([
				[0, 0],
				[1, 0]
			])
		})

		it('goes on with the next account when a snapshot can not be read', async () => {
			const [failed, next] = [await start(0, () => {}), await start(0, () => {})]
			await failed.state.keys.set({ 'app-state-sync-key': { [keyId]: null } })
			await failed.sync()
			expect(await failed.saved()).toBeUndefined()
			await next.sync()
			expect(await next.saved()).toEqual(next.synced)
		})

		describe.each([1, 2])('in pause %d', pause => {
			it('saves and tells nothing when the connection closes, and everything after the next one', async () => {
				const test = await start(pause, () => test.connection(false))
				await test.sync()
				test.ev.flush()
				expect(test.pauses()).toBeGreaterThanOrEqual(pause)
				expect(test.late).toEqual([])
				expect(await test.saved()).toBeUndefined()
				expect(test.pinned).toEqual([])
				test.connection(true)
				await test.sync()
				test.ev.flush()
				expect(await test.saved()).toEqual(test.synced)
				expect(test.pinned).toEqual([PINNED])
			})

			it('writes nothing for an old connection when a new one opened meanwhile', async () => {
				const test = await start(pause, () => {
					test.connection(false)
					test.connection(true)
				})
				await test.sync()
				test.ev.flush()
				expect(await test.saved()).toBeUndefined()
				expect(test.pinned).toEqual([])
			})

			it('brings nothing back when the login is removed', async () => {
				const test = await start(pause, async ({ state }) => {
					await state.keys.set({ 'app-state-sync-key': { [keyId]: null } })
					test.connection(false)
				})
				await test.sync()
				expect(test.late).toEqual([])
				expect(await test.saved()).toBeUndefined()
			})

			it('lets another sync of the collection wait, and tells the app once', async () => {
				let second: Promise<void> | undefined
				const test = await start(pause, () => {
					second = test.sync()
				})
				await test.sync()
				await second
				test.ev.flush()
				expect(test.requests.map(({ attrs }) => attrs.version)).toEqual(['0', '1'])
				expect(await test.saved()).toEqual(test.synced)
				expect(test.pinned).toEqual([PINNED])
			})

			it('sends a change of the app after the snapshot', async () => {
				let change: Promise<void> | undefined
				const test = await start(pause, ({ sock }) => {
					change = sock.chatModify({ pin: true }, OTHER)
				})
				await test.sync()
				await change
				test.ev.flush()
				// the first sync, the one before the change, and the change
				expect(test.requests.map(({ attrs }) => attrs.version)).toEqual(['0', '1', '1'])
				expect(await test.saved()).toMatchObject({ version: 2 })
				// pinning a chat also takes it out of the archive
				expect(Object.keys((await test.saved())!.indexValueMap)).toHaveLength(1002)
				expect(test.pinned).toEqual([PINNED, OTHER])
			})
		})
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

describe('the salt of accounts that synced with an older version', () => {
	const name = 'regular_high'
	const salt = Buffer.alloc(32, 5)
	const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation

	const encode = async (
		state: Awaited<ReturnType<typeof encodeSyncdPatch>>['state'],
		index: string[],
		syncAction: proto.ISyncActionValue,
		operation = SET
	) => {
		const next = await encodeSyncdPatch(
			{ type: name, apiVersion: 1, operation, index, syncAction } as WAPatchCreate,
			keyId,
			state,
			async () => key
		)
		return { state: next.state, patch: { ...next.patch, version: { version: next.state.version } } }
	}

	const start = async (savedVersion: number) => {
		const context = await setup()
		const { state, ev, connectionEnd, responses } = context
		state.creds.accountSyncCounter = 1
		const events: string[] = []
		ev.process(update => {
			events.push(...Object.keys(update))
			if (update['creds.update']) Object.assign(state.creds, update['creds.update'])
		})

		const mute = await encode(newLTHashState(), ['mute', '15555550101@s.whatsapp.net'], {
			muteAction: { muted: true, muteEndTimestamp: -1 }
		})
		const set = await encode(mute.state, ['nct_salt_sync'], { nctSaltSyncAction: { salt } })
		const remove = await encode(set.state, ['nct_salt_sync'], { nctSaltSyncAction: {} }, REMOVE)
		await state.keys.set({ 'app-state-sync-version': { [name]: { ...set.state, version: savedVersion } } })
		const snapshot = await makeEncryptedSnapshot([mute.patch, set.patch])
		const sendSnapshot = (more: boolean) =>
			responses.push(() => ({
				tag: 'collection',
				attrs: { name, has_more_patches: String(more) },
				content: [{ tag: 'snapshot', attrs: {}, content: snapshot }]
			}))

		const reconnect = async () => {
			for (const end of connectionEnd) end()
			ev.emit('connection.update', { connection: 'open' })
			await new Promise(resolve => setTimeout(resolve, 50))
		}

		return { ...context, events, remove, sendSnapshot, reconnect }
	}

	const asked = (requests: BinaryNode[]) => requests.map(({ attrs }) => [attrs.version, attrs.return_snapshot])

	it('is read from a snapshot, without repeating or saving anything else', async () => {
		const { state, events, requests, sendSnapshot, reconnect } = await start(2)
		const before = (await state.keys.get('app-state-sync-version', [name]))[name]
		sendSnapshot(false)
		await reconnect()
		expect(state.creds.nctSalt).toEqual(salt)
		expect(asked(requests)).toEqual([['0', 'true']])
		// the mute in the snapshot is not reported, the blocklist comes with every login
		expect(new Set(events)).toEqual(new Set(['connection.update', 'blocklist.set', 'creds.update']))
		expect((await state.keys.get('app-state-sync-version', [name]))[name]).toEqual(before)

		await reconnect()
		expect(requests).toHaveLength(1)
	})

	it('is looked up once if the account has none', async () => {
		const { state, requests, responses, remove, sendSnapshot, reconnect } = await start(3)
		sendSnapshot(true)
		responses.push(() => patchReply(name, [remove.patch]))
		await reconnect()
		expect(state.creds.nctSalt).toEqual(Buffer.alloc(0))
		await reconnect()
		expect(asked(requests)).toEqual([
			['0', 'true'],
			['2', 'false']
		])
	})

	it('is looked up again on the next connection after a failure or an old snapshot', async () => {
		const { state, requests, responses, sendSnapshot, reconnect } = await start(3)
		responses.push(() => {
			throw new Error('Connection Closed')
		})
		await reconnect()
		expect(state.creds.nctSalt).toBeUndefined()
		sendSnapshot(false)
		await reconnect()
		expect(state.creds.nctSalt).toBeUndefined()

		await state.keys.set({ 'app-state-sync-version': { [name]: { ...newLTHashState(), version: 2 } } })
		sendSnapshot(false)
		await reconnect()
		expect(state.creds.nctSalt).toEqual(salt)
		expect(requests).toHaveLength(3)
	})

	it('asks the phone for a missing key, and is read on the connection after it arrives', async () => {
		const { state, ev, sendSnapshot, reconnect } = await start(0)
		const asked: string[][] = []
		registerAppStateKeyRequester(ev, async keyIds => {
			asked.push(keyIds)
		})
		await state.keys.set({ 'app-state-sync-key': { [keyId]: null } })
		sendSnapshot(false)
		await reconnect()
		expect(asked).toEqual([[keyId]])
		expect(state.creds.nctSalt).toBeUndefined()

		await state.keys.set({ 'app-state-sync-key': { [keyId]: key } })
		sendSnapshot(false)
		await reconnect()
		expect(state.creds.nctSalt).toEqual(salt)
	})

	it('waits for the first sync, also if the same socket connects again', async () => {
		const { state, requests, sendSnapshot, reconnect } = await start(2)
		state.creds.accountSyncCounter = 0
		await reconnect()
		expect(requests).toHaveLength(0)
		state.creds.accountSyncCounter = 1
		sendSnapshot(false)
		await reconnect()
		expect(state.creds.nctSalt).toEqual(salt)
	})
})

describe('the events of a sync', () => {
	const chats = ['15555550101@s.whatsapp.net', '15555550102@s.whatsapp.net', '15555550103@s.whatsapp.net']
	const own = '15555550104@s.whatsapp.net'

	/** pins the first two chats in two pages of one collection, and mutes the third in another collection */
	const setupChanges = async () => {
		const test = await setup()
		const set = { apiVersion: 5, operation: proto.SyncdMutation.SyncdOperation.SET }
		const pin = (jid: string): WAPatchCreate => ({
			...set,
			type: 'regular_low',
			index: ['pin_v1', jid],
			syncAction: { pinAction: { pinned: true } }
		})
		const getKey = async () => key
		const first = await encodeSyncdPatch(pin(chats[0]!), keyId, newLTHashState(), getKey)
		const second = await encodeSyncdPatch(pin(chats[1]!), keyId, first.state, getKey)
		const mute = await encodeSyncdPatch(
			{ ...set, type: 'regular_high', index: ['mute', chats[2]!], syncAction: { muteAction: { muted: true } } },
			keyId,
			newLTHashState(),
			getKey
		)
		const [page1, page2, page3] = [first, second, mute].map(({ patch, state: { version } }) => ({
			...patch,
			version: { version }
		}))
		test.responses.push(
			() => patchReply('regular_low', [page1!], true),
			() => patchReply('regular_low', [page2!]),
			() => patchReply('regular_high', [page3!])
		)
		const events: string[][] = []
		test.ev.on('chats.update', updates => events.push(updates.map(({ id }) => id!)))
		return { ...test, events }
	}

	// longer than buffered events wait
	const pause = () => new Promise(resolve => setTimeout(resolve, 150))

	it('come in one piece for each collection', async () => {
		const { sock, events } = await setupChanges()
		await sock.resyncAppState(['regular_low'], false)
		await pause()
		expect(events).toEqual([chats.slice(0, 2)])
	})

	it('stay together with those of the buffered function that an app syncs in', async () => {
		const { sock, ev, events } = await setupChanges()
		await ev.createBufferedFunction(async () => {
			ev.emit('chats.update', [{ id: own, archived: true }])
			await sock.resyncAppState(['regular_low', 'regular_high'], false)
			await pause()
			expect(events).toEqual([])
		})()
		await pause()
		expect(events).toEqual([[own, ...chats]])
	})
})

describe('updateStatusMute', () => {
	it('syncs mute from the phone and unmute from this device with local aliases only', async () => {
		const { sock, ev, responses, requests, getLIDsForPNs, getPNsForLIDs } = await setup()
		const changes: unknown[] = []
		ev.on('status-mute.update', change => changes.push(change))
		ev.on('chats.update', change => changes.push(change))
		const patch: WAPatchCreate = {
			type: 'regular_high',
			apiVersion: 7,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['userStatusMute', '123@s.whatsapp.net'],
			syncAction: { userStatusMuteAction: { muted: true } }
		}
		expect(chatModificationToAppPatch({ statusMute: true }, '123:4@s.whatsapp.net')).toEqual({
			...patch,
			syncAction: { ...patch.syncAction, timestamp: expect.any(Number) }
		})
		const remote = await encodeSyncdPatch(patch, keyId, newLTHashState(), async () => key)
		responses.push(() => patchReply('regular_high', [{ ...remote.patch, version: { version: remote.state.version } }]))
		await sock.updateStatusMute('7:1@lid', false)
		expect(changes).toEqual([
			{ id: '123@s.whatsapp.net', idAlt: '7@lid', muted: true },
			{ id: '7@lid', idAlt: '123@s.whatsapp.net', muted: false }
		])
		expect(getLIDsForPNs).toHaveBeenCalledWith(['123@s.whatsapp.net'], { useUSync: false })
		expect(getPNsForLIDs).toHaveBeenCalledWith(['7@lid'])
		expect(requests.filter(r => getBinaryNodeChild(r, 'patch'))).toMatchObject([
			{ attrs: { name: 'regular_high', version: '1' } }
		])
	})

	it('ignores malformed and retracted preferences and rejects invalid posters before sync', async () => {
		const { sock, ev, requests } = await setup()
		const changed = jest.fn()
		ev.on('status-mute.update', changed)
		const mutation = {
			index: ['userStatusMute', '7@lid'],
			syncAction: { value: { userStatusMuteAction: { muted: false } } }
		}
		processSyncAction({ ...mutation, operation: proto.SyncdMutation.SyncdOperation.REMOVE }, ev, me)
		processSyncAction({ ...mutation, syncAction: { value: { userStatusMuteAction: {} } } }, ev, me)
		processSyncAction({ ...mutation, index: ['userStatusMute', 'bad'] }, ev, me)
		expect(changed).not.toHaveBeenCalled()
		// a group's statuses can be muted too
		processSyncAction({ ...mutation, index: ['userStatusMute', '120363000000000001@g.us'] }, ev, me)
		expect(changed).toHaveBeenCalledWith({ id: '120363000000000001@g.us', muted: false })
		await expect(sock.updateStatusMute('status@broadcast', true)).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(requests).toEqual([])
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

async function uploadedMutation(requests: BinaryNode[], name: WAPatchName) {
	const upload = requests.find(request => getBinaryNodeChild(request, 'patch'))
	expect(upload?.attrs).toEqual({ name, version: '0', return_snapshot: 'false' })
	const patch = proto.SyncdPatch.decode(getBinaryNodeChild(upload, 'patch')?.content as Uint8Array)
	const decoded: ChatMutation[] = []
	await decodeSyncdMutations(
		patch.mutations,
		newLTHashState(),
		async () => key,
		m => decoded.push(m),
		true
	)
	expect(decoded).toHaveLength(1)
	return decoded[0]
}

describe('setFavorites', () => {
	it('writes one ordered SET, collapses known aliases and clears with an empty SET', async () => {
		const { sock, ev, requests } = await setup()
		const updates: string[][] = []
		ev.on('favorites.update', ({ ids }) => updates.push(ids))
		await sock.setFavorites(['team@g.us', 'shop:4@s.whatsapp.net', 'other@lid', 'alias@lid'])
		expect(await uploadedMutation(requests, 'regular_high')).toMatchObject({
			index: ['favorites'],
			operation: proto.SyncdMutation.SyncdOperation.SET,
			syncAction: {
				version: 1,
				value: { favoritesAction: { favorites: [{ id: 'team@g.us' }, { id: 'alias@lid' }, { id: 'other@lid' }] } }
			}
		})
		await sock.setFavorites([])
		expect(updates).toEqual([['team@g.us', 'alias@lid', 'other@lid'], []])
	})

	it('rejects non-chat addresses and too many chats before syncing', async () => {
		const { sock, requests } = await setup()
		for (const ids of [['status@broadcast'], ['bad'], Array.from({ length: 101 }, (_, i) => i + '@lid')]) {
			await expect(sock.setFavorites(ids)).rejects.toMatchObject({ output: { statusCode: 400 } })
		}

		expect(requests).toHaveLength(0)
	})

	it('does not overwrite another device during the pre-upload sync', async () => {
		const { sock, responses, requests } = await setup()
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular_high',
				apiVersion: 1,
				index: ['favorites'],
				operation: proto.SyncdMutation.SyncdOperation.SET,
				syncAction: { favoritesAction: { favorites: [{ id: 'other@lid' }] } }
			},
			keyId,
			newLTHashState(),
			async () => key
		)
		responses.push(() => patchReply('regular_high', [{ ...patch, version: { version: state.version } }]))
		await expect(sock.setFavorites([])).rejects.toMatchObject({ output: { statusCode: 409 } })
		expect(requests.some(request => getBinaryNodeChild(request, 'patch'))).toBe(false)
	})
})

describe('upsertChatNote', () => {
	it('keys the note by the resolved chat and keeps creation time and ID on edit', async () => {
		const { sock, requests, ev } = await setup()
		const updates: unknown[] = []
		ev.on('chat-notes.update', note => updates.push(note))
		const createdAt = 1700000000000
		const id = await sock.upsertChatNote('shop@s.whatsapp.net', { createdAt, content: 'Opening hours' })
		expect(id).toBe('CZNKfUxT33w/XK1g6HVHhJBMERfW2Q82TVpmA1L1lNQ=')
		const mutation = await uploadedMutation(requests, 'regular_low')
		expect(mutation).toMatchObject({
			index: ['note_edit', id],
			operation: proto.SyncdMutation.SyncdOperation.SET,
			syncAction: {
				version: 7,
				value: {
					noteEditAction: { chatJid: 'alias@lid', type: 1, unstructuredContent: 'Opening hours' }
				}
			}
		})
		await sock.upsertChatNote('alias@lid', { id: 'original', createdAt, content: 'Weekdays' })
		expect(updates).toEqual(
			['Opening hours', 'Weekdays'].map((content, i) => ({
				id: i ? 'original' : id,
				content,
				createdAt,
				modifiedAt: expect.any(Number),
				chatJid: 'alias@lid',
				deleted: false,
				type: 'unstructured'
			}))
		)
	})

	it('preserves an existing note ID when editing through a phone address', async () => {
		const { sock, requests } = await setup()
		await expect(sock.upsertChatNote('shop@s.whatsapp.net', { id: 'original', content: 'Updated' })).resolves.toBe(
			'original'
		)
		expect(await uploadedMutation(requests, 'regular_low')).toMatchObject({
			index: ['note_edit', 'original'],
			syncAction: { value: { noteEditAction: { chatJid: 'alias@lid', unstructuredContent: 'Updated' } } }
		})
	})

	it('rejects invalid notes and chats with no resolved user before uploading', async () => {
		const { sock, requests } = await setup()
		for (const [jid, content] of [
			['support@bot', 'text'],
			['0@c.us', 'text'],
			['team@g.us', 'text'],
			['unknown@s.whatsapp.net', 'text'],
			['id@lid', ' '],
			['id@lid', 'x'.repeat(5001)]
		] as const) {
			await expect(sock.upsertChatNote(jid, { content })).rejects.toMatchObject({ output: { statusCode: 400 } })
		}

		expect(requests).toHaveLength(0)
	})
})

async function bootstrapDownload() {
	const syncType = proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP
	const mediaKey = Buffer.alloc(32, 3)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'md-msg-hist')
	const plain = deflateSync(proto.HistorySync.encode({ syncType, conversations: [{ id: 'customer@lid' }] }).finish())
	const cipher = createCipheriv('aes-256-cbc', cipherKey!, iv!)
	const enc = Buffer.concat([cipher.update(plain), cipher.final()])
	const body = Buffer.concat([enc, hmacSign(Buffer.concat([iv!, enc]), macKey!).subarray(0, 10)])
	const fetchMock = jest.spyOn(globalThis, 'fetch')
	cleanup.push(() => {
		fetchMock.mockRestore()
	})
	const msg = {
		key: { id: 'history', remoteJid: me.id, fromMe: true },
		messageTimestamp: 1700000000,
		message: {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
				historySyncNotification: {
					syncType: proto.Message.HistorySyncType.INITIAL_BOOTSTRAP,
					directPath: '/history',
					mediaKey,
					chunkOrder: 0
				}
			}
		}
	}
	return { msg, fetchMock, syncType, response: new Response(new Uint8Array(body)) }
}

it('finishes a bootstrap download once across a dropped connection and reconnect', async () => {
	const { sock, ev, state, connectionEnd } = await setup({
		autoConnect: false,
		fireInitQueries: false,
		markOnlineOnConnect: false
	})
	const { msg, fetchMock, response } = await bootstrapDownload()
	const imports: unknown[] = []
	ev.on('messaging-history.set', data => imports.push(data))
	ev.on('creds.update', data => Object.assign(state.creds, data))
	fetchMock.mockImplementationOnce(async (_, options) => {
		for (const close of connectionEnd) close()
		ev.emit('connection.update', { connection: 'close' })
		ev.emit('connection.update', { connection: 'open' })
		options?.signal?.throwIfAborted()
		return response
	})
	await sock.upsertInboundMessage(msg, 'notify')
	await sock.upsertInboundMessage(msg, 'notify')
	ev.flush()
	expect(fetchMock).toHaveBeenCalledTimes(1)
	expect(imports).toMatchObject([{ chats: [{ id: 'customer@lid' }], isLatest: true }])
	expect(state.creds.processedHistoryMessages).toHaveLength(1)

	const followup = structuredClone(msg)
	followup.key.id = 'next-chunk'
	Object.assign(followup.message.protocolMessage.historySyncNotification, {
		chunkOrder: 1,
		initialHistBootstrapInlinePayload: deflateSync(
			proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [{ id: 'second@lid' }]
			}).finish()
		)
	})
	await sock.upsertInboundMessage(followup, 'notify')
	ev.flush()
	expect(imports).toMatchObject([{ isLatest: true }, { chats: [{ id: 'second@lid' }], isLatest: false }])
})

it('downloads history when request options are explicitly undefined', async () => {
	const { sock, ev } = await setup({ options: undefined })
	const { msg, fetchMock, response } = await bootstrapDownload()
	fetchMock.mockResolvedValueOnce(response)
	const imports: unknown[] = []
	ev.on('messaging-history.set', data => imports.push(data))
	await sock.upsertInboundMessage(msg, 'notify')
	ev.flush()
	expect(imports).toMatchObject([{ chats: [{ id: 'customer@lid' }] }])
})

it("stops a history download with the caller's signal, also on Node versions without AbortSignal.any", async () => {
	const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
	Reflect.deleteProperty(AbortSignal, 'any')
	cleanup.push(() => {
		if (any) Object.defineProperty(AbortSignal, 'any', any)
	})
	expect('any' in AbortSignal).toBe(false)
	const caller = new AbortController()
	const { sock } = await setup({ options: { signal: caller.signal } })
	const { msg, fetchMock } = await bootstrapDownload()
	fetchMock.mockImplementationOnce(async (_, options) => {
		expect(options?.signal?.aborted).toBe(false)
		caller.abort(new Error('stopped by the caller'))
		options?.signal?.throwIfAborted()
		throw new Error('still running')
	})
	await expect(sock.upsertInboundMessage(msg, 'notify')).rejects.toThrow('stopped by the caller')
	expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('imports a recovered bootstrap chunk once, even if the notification is redelivered', async () => {
	const { sock, ev } = await setup()
	const { msg, fetchMock, syncType, response } = await bootstrapDownload()
	fetchMock
		.mockRejectedValueOnce(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
		.mockResolvedValueOnce(response)
	const imports: unknown[] = []
	const statuses: unknown[] = []
	const errors: unknown[] = []
	ev.on('messaging-history.set', data => imports.push(data))
	ev.on('messaging-history.status', data => statuses.push(data))
	ev.on('messaging-history.error', data => errors.push(data))
	await sock.upsertInboundMessage(msg, 'notify')
	await sock.upsertInboundMessage(msg, 'notify')
	ev.flush()
	expect(fetchMock).toHaveBeenCalledTimes(2)
	expect(imports).toMatchObject([{ chats: [{ id: 'customer@lid' }], isLatest: true }])
	expect(statuses).toEqual([{ syncType, status: 'complete', explicit: true }])
	expect(errors).toEqual([])
})

describe('reorderLabels', () => {
	it('sets the full order without the device-local list', async () => {
		const { sock, requests, ev } = await setup()
		const received: unknown[] = []
		ev.on('labels.reorder', update => received.push(update))
		await sock.reorderLabels([3, -1004, 1])
		expect(await uploadedMutation(requests, 'regular')).toMatchObject({
			index: ['label_reordering'],
			operation: proto.SyncdMutation.SyncdOperation.SET,
			syncAction: { version: 3, value: { labelReorderingAction: { sortedLabelIds: [3, 1] } } }
		})
		expect(received).toEqual([{ sortedLabelIds: [3, 1] }])
	})

	it('rejects empty, duplicate or out-of-range IDs and concurrent changes', async () => {
		const { sock, requests, responses } = await setup()
		for (const ids of [[], [-1004], [3, 3], [2 ** 31], [1.5]]) {
			await expect(sock.reorderLabels(ids)).rejects.toMatchObject({ output: { statusCode: 400 } })
		}

		expect(requests).toHaveLength(0)
		const { patch, state } = await encodeSyncdPatch(
			{
				type: 'regular',
				apiVersion: 3,
				index: ['label_reordering'],
				operation: proto.SyncdMutation.SyncdOperation.SET,
				syncAction: { labelReorderingAction: { sortedLabelIds: [1, 2] } }
			},
			keyId,
			newLTHashState(),
			async () => key
		)
		responses.push(() => patchReply('regular', [{ ...patch, version: { version: state.version } }]))
		await expect(sock.reorderLabels([2, 1])).rejects.toMatchObject({ output: { statusCode: 409 } })
		expect(requests.some(request => getBinaryNodeChild(request, 'patch'))).toBe(false)
	})
})

it.each([true, false])('carries optional label fields only on edits (deleted=%s)', async deleted => {
	const { sock, requests } = await setup()
	const type = proto.SyncActionValue.LabelEditAction.ListType.CUSTOM
	await sock.addLabel('', { id: '3', name: 'Bakery', deleted, type, isActive: false })
	const mutation = await uploadedMutation(requests, 'regular')
	expect(mutation).toMatchObject({
		index: ['label_edit', '3'],
		operation: proto.SyncdMutation.SyncdOperation.SET,
		syncAction: { version: 3, value: { labelEditAction: { name: 'Bakery', deleted } } }
	})
	const action = mutation?.syncAction.value?.labelEditAction
	expect(action?.type).toBe(deleted ? null : type)
	expect(action?.isActive).toBe(deleted ? null : false)
})
