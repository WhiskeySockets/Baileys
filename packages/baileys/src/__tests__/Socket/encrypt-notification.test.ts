import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationState, SignalDataTypeMap } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	open = true
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG, INITIAL_PREKEY_COUNT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, signedKeyPair } = await import('../../Utils/crypto')
const { encodeBigEndian } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const encryptNotification = (id: string, content: BinaryNode[]): BinaryNode => ({
	tag: 'notification',
	attrs: { from: S_WHATSAPP_NET, type: 'encrypt', id, t: Math.floor(Date.now() / 1000).toString() },
	content
})

describe('encrypt notification from the server', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
	})

	it('acks an encrypt notification without <count> and does not throw', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
		const errorSpy = jest.spyOn(logger, 'error')

		const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, logger, auth: state, markOnlineOnConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		teardown = async () => {
			try {
				await sock.end(undefined)
			} finally {
				await clear()
			}
		}

		const [handle] = sock.ws.listeners('CB:notification')
		if (!handle) {
			throw new Error('Missing notification handler')
		}

		await handle(encryptNotification('no-count-1', [{ tag: 'other', attrs: { value: '10' } }]))

		const handlerErrors = errorSpy.mock.calls.filter(args =>
			args.some(arg => typeof arg === 'string' && arg.includes('handling notification'))
		)
		expect(handlerErrors).toEqual([])

		const sent = await Promise.all(ws.sent.map(decodeSentFrame))
		expect(sent).toEqual([
			expect.objectContaining({
				tag: 'ack',
				attrs: expect.objectContaining({ id: 'no-count-1', class: 'notification' })
			})
		])
	})

	describe('one-time pre-key refill', () => {
		type Sock = ReturnType<typeof makeWASocket>

		/** Keeps the keys in memory: a file for each key of a full batch takes longer than the test itself */
		const makeState = (): AuthenticationState => {
			const rows = new Map<string, unknown>()
			return {
				creds: initAuthCreds(),
				keys: {
					get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
						Object.fromEntries(
							ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
						) as { [id: string]: SignalDataTypeMap[T] },
					set: async data => {
						for (const [type, entries] of Object.entries(data)) {
							for (const [id, value] of Object.entries(entries)) {
								if (value) rows.set(`${type}/${id}`, value)
								else rows.delete(`${type}/${id}`)
							}
						}
					},
					listIds: async function* (type) {
						for (const key of rows.keys()) if (key.startsWith(`${type}/`)) yield key.slice(type.length + 1)
					}
				}
			}
		}

		const setup = async () => {
			const state = makeState()
			state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				markOnlineOnConnect: false,
				transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
			})
			const ws = sock.ws as unknown as FakeSocketClient
			teardown = () => sock.end(undefined)

			const [handle] = sock.ws.listeners('CB:notification')
			if (!handle) {
				throw new Error('Missing notification handler')
			}

			return { sock, ws, state, handle }
		}

		const sentNodes = async (ws: FakeSocketClient) => Promise.all(ws.sent.map(decodeSentFrame))

		const isPreKeyUpload = (node: BinaryNode) =>
			node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && node.attrs.type === 'set'

		/** Waits until the socket sent a node matching `match`, then answers it with an empty iq result */
		const answerNext = async (
			sock: Sock,
			ws: FakeSocketClient,
			match: (node: BinaryNode) => boolean,
			content?: BinaryNode[]
		) => {
			// a full batch is generated and stored first; a fixed iteration budget runs out when the suite runs in parallel
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				const node = (await sentNodes(ws)).find(match)
				if (node) {
					sock.ws.emit(`TAG:${node.attrs.id}`, {
						tag: 'iq',
						attrs: { id: node.attrs.id!, type: 'result', from: S_WHATSAPP_NET },
						content
					})
					return node
				}

				await new Promise(resolve => setTimeout(resolve, 5))
			}

			throw new Error('expected node was not sent')
		}

		/** the upload runs detached from the notification, so wait for its result to land in the creds */
		const uploadDone = async (state: { creds: { firstUnuploadedPreKeyId: number } }, firstUnuploaded: number) => {
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				if (state.creds.firstUnuploadedPreKeyId === firstUnuploaded) return
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			throw new Error('pre-key upload did not finish')
		}

		const uploadedKeys = (node: BinaryNode) =>
			getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key').map(key => {
				const id = getBinaryNodeChild(key, 'id')!.content as Uint8Array
				return {
					id: (id[0]! << 16) | (id[1]! << 8) | id[2]!,
					value: Buffer.from(getBinaryNodeChild(key, 'value')!.content as Uint8Array)
				}
			})

		it.each(['0', '4', '10', '500'])(
			'uploads a full WA Web batch on an encrypt notification with <count value="%s">',
			async value => {
				const { sock, ws, state, handle } = await setup()

				const handled = handle(encryptNotification(`count-${value}`, [{ tag: 'count', attrs: { value } }]))
				const upload = await answerNext(sock, ws, isPreKeyUpload)
				await handled
				await uploadDone(state, 1 + INITIAL_PREKEY_COUNT)

				expect(uploadedKeys(upload)).toHaveLength(INITIAL_PREKEY_COUNT)
				expect(state.creds.firstUnuploadedPreKeyId).toBe(1 + INITIAL_PREKEY_COUNT)
				expect(state.creds.nextPreKeyId).toBe(1 + INITIAL_PREKEY_COUNT)
			}
		)

		it('reuses generated but not uploaded pre-keys and only generates the shortfall', async () => {
			const { sock, ws, state, handle } = await setup()

			const pending: { [id: string]: ReturnType<typeof Curve.generateKeyPair> } = {}
			for (let id = 1; id <= 100; id++) {
				pending[id] = Curve.generateKeyPair()
			}

			await state.keys.set({ 'pre-key': pending })
			state.creds.firstUnuploadedPreKeyId = 1
			state.creds.nextPreKeyId = 101

			const handled = handle(encryptNotification('reuse-1', [{ tag: 'count', attrs: { value: '0' } }]))
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await handled
			await uploadDone(state, 1 + INITIAL_PREKEY_COUNT)

			const keys = uploadedKeys(upload)
			expect(keys.map(k => k.id)).toEqual(Array.from({ length: INITIAL_PREKEY_COUNT }, (_, i) => i + 1))
			for (const key of keys.slice(0, 100)) {
				expect(key.value.equals(Buffer.from(pending[key.id]!.public))).toBe(true)
			}

			expect(state.creds.nextPreKeyId).toBe(1 + INITIAL_PREKEY_COUNT)
			expect(state.creds.firstUnuploadedPreKeyId).toBe(1 + INITIAL_PREKEY_COUNT)
		})

		it('never gives a retry receipt a key of the upload in flight', async () => {
			const { sock, ws, state } = await setup()
			state.creds.account = {
				details: Buffer.alloc(1),
				accountSignatureKey: Buffer.alloc(32, 1),
				accountSignature: Buffer.alloc(64, 2),
				deviceSignature: Buffer.alloc(64, 3)
			}

			const uploading = sock.uploadPreKeys()
			const waitFor = async (match: (node: BinaryNode) => boolean) => {
				for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
					const node = (await sentNodes(ws)).find(match)
					if (node) return node
					await new Promise(resolve => setTimeout(resolve, 5))
				}

				throw new Error('expected node was not sent')
			}

			const upload = await waitFor(isPreKeyUpload)
			const message: BinaryNode = {
				tag: 'message',
				attrs: { from: '200000000000001@lid', id: 'RETRY1', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
			}
			await sock.sendRetryRequest(message, true)
			const receipt = await waitFor(node => node.tag === 'receipt' && node.attrs.type === 'retry')
			const key = getBinaryNodeChild(getBinaryNodeChild(receipt, 'keys'), 'key')
			const id = Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3)

			expect(uploadedKeys(upload).map(uploaded => uploaded.id)).not.toContain(id)
			await answerNext(sock, ws, isPreKeyUpload)
			await uploading
			// the confirmed upload does not make the key of the receipt free again
			expect(state.creds.nextPreKeyId).toBe(id + 1)
			expect(state.creds.firstUnuploadedPreKeyId).toBe(id + 1)
		})

		const idsFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i)

		/** The store can't save the next pre-keys. `failing` is called when it is asked to */
		const failNextSave = (state: Awaited<ReturnType<typeof setup>>['state'], failing = async () => {}) => {
			const set = state.keys.set.bind(state.keys)
			let failed = false
			jest.spyOn(state.keys, 'set').mockImplementation(async data => {
				if (data['pre-key'] && !failed) {
					failed = true
					await failing()
					throw new Error('disk full')
				}

				await set(data)
			})
		}

		it('sends a whole batch after one that could not be saved', async () => {
			const { sock, ws, state } = await setup()
			failNextSave(state)

			await expect(sock.uploadPreKeys(20)).rejects.toThrow('disk full')
			expect((await sentNodes(ws)).filter(isPreKeyUpload)).toEqual([])

			const uploading = sock.uploadPreKeys(20)
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await uploading
			expect(uploadedKeys(upload).map(({ id }) => id)).toEqual(idsFrom(21, 20))
			expect(state.creds).toMatchObject({ nextPreKeyId: 41, firstUnuploadedPreKeyId: 41 })
		})

		it('sends new keys, once, when the saved credentials count keys that are not in the store', async () => {
			const { sock, ws, state } = await setup()
			Object.assign(state.creds, { nextPreKeyId: 101, firstUnuploadedPreKeyId: 1 })

			const uploading = Promise.all([sock.uploadPreKeys(100), sock.uploadPreKeys(100)])
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await uploading

			expect(uploadedKeys(upload).map(({ id }) => id)).toEqual(idsFrom(101, 100))
			expect((await sentNodes(ws)).filter(isPreKeyUpload)).toHaveLength(1)
			expect(state.creds).toMatchObject({ nextPreKeyId: 201, firstUnuploadedPreKeyId: 201 })
		})

		it('keeps the ID of a retry receipt that came while the save of an upload failed', async () => {
			const { sock, ws, state } = await setup()
			state.creds.account = {
				details: Buffer.alloc(1),
				accountSignatureKey: Buffer.alloc(32, 1),
				accountSignature: Buffer.alloc(64, 2),
				deviceSignature: Buffer.alloc(64, 3)
			}
			let receiptSent: Promise<unknown> | undefined
			failNextSave(state, async () => {
				const message: BinaryNode = {
					tag: 'message',
					attrs: { from: '200000000000001@lid', id: 'RETRY2', type: 'text', t: '1700000000' },
					content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
				}
				receiptSent = sock.sendRetryRequest(message, true)
				// it waits for the lock of the upload now
				await new Promise(resolve => setTimeout(resolve, 20))
			})

			await expect(sock.uploadPreKeys(20)).rejects.toThrow('disk full')
			await receiptSent
			const receipt = (await sentNodes(ws)).find(node => node.tag === 'receipt' && node.attrs.type === 'retry')
			const key = getBinaryNodeChild(getBinaryNodeChild(receipt, 'keys'), 'key')
			const id = Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3)
			// after the IDs that the upload had taken
			expect(id).toBe(21)
			expect(state.creds).toMatchObject({ nextPreKeyId: 22, firstUnuploadedPreKeyId: 22 })

			const uploading = sock.uploadPreKeys(20)
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await uploading
			expect(uploadedKeys(upload).map(uploaded => uploaded.id)).toEqual(idsFrom(id + 1, 20))
		})

		it('acks the notification without waiting for the upload', async () => {
			const { sock, ws, state, handle } = await setup()

			await handle(encryptNotification('ack-first-1', [{ tag: 'count', attrs: { value: '3' } }]))
			// the upload has not been answered, and the notification is already acked
			expect(state.creds.firstUnuploadedPreKeyId).toBe(1)
			expect(await sentNodes(ws)).toContainEqual(
				expect.objectContaining({
					tag: 'ack',
					attrs: expect.objectContaining({ id: 'ack-first-1', class: 'notification' })
				})
			)

			await answerNext(sock, ws, isPreKeyUpload)
			await uploadDone(state, 1 + INITIAL_PREKEY_COUNT)
		})

		it('shares an upload already in flight instead of starting a second one', async () => {
			const { sock, ws, handle } = await setup()

			const inFlight = sock.uploadPreKeys()
			const handled = handle(encryptNotification('in-flight-1', [{ tag: 'count', attrs: { value: '3' } }]))
			await answerNext(sock, ws, isPreKeyUpload)
			await Promise.all([inFlight, handled])

			expect((await sentNodes(ws)).filter(isPreKeyUpload)).toHaveLength(1)
		})

		it('uploads a full batch on connect when the server count is low', async () => {
			const { sock, ws } = await setup()

			const checked = sock.uploadPreKeysToServerIfRequired()
			await answerNext(sock, ws, node => node.tag === 'iq' && node.attrs.type === 'get', [
				{ tag: 'count', attrs: { value: '3' } }
			])
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await checked

			expect(uploadedKeys(upload)).toHaveLength(INITIAL_PREKEY_COUNT)
		})

		it('uploads a full batch when the server has no keys of this device', async () => {
			const { sock, ws } = await setup()

			const digest = sock.digestKeyBundle()
			const { attrs } = await answerNext(sock, ws, node => node.tag === 'iq' && node.attrs.type === 'get', [
				{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }
			])
			expect(attrs.xmlns).toBe('encrypt')
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await digest

			expect(uploadedKeys(upload)).toHaveLength(INITIAL_PREKEY_COUNT)
		})

		const isDigestQuery = (node: BinaryNode) => !!getBinaryNodeChild(node, 'digest')
		const notFound = [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]

		it('saves that the keys matched, then only lists them, until the next upload', async () => {
			const { sock, ws, state } = await setup()
			const saved = jest.fn()
			sock.ev.on('creds.update', saved)
			const uploading = sock.uploadPreKeys()
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await uploading

			const { signedIdentityKey, signedPreKey, registrationId } = state.creds
			const keys = uploadedKeys(upload)
			const hash = createHash('sha1')
				.update(signedIdentityKey.public)
				.update(signedPreKey.keyPair.public)
				.update(signedPreKey.signature)
			for (const { value } of keys) hash.update(value)
			const digest: BinaryNode = {
				tag: 'digest',
				attrs: {},
				content: [
					{ tag: 'registration', attrs: {}, content: encodeBigEndian(registrationId) },
					{ tag: 'identity', attrs: {}, content: signedIdentityKey.public },
					getBinaryNodeChild(upload, 'skey')!,
					{
						tag: 'list',
						attrs: {},
						content: keys.map(({ id }) => ({ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) }))
					},
					{ tag: 'hash', attrs: {}, content: hash.digest() }
				]
			}
			const get = jest.spyOn(state.keys, 'get')
			const answered = new Set<string>()
			const check = async () => {
				saved.mockClear()
				get.mockClear()
				const checking = sock.digestKeyBundle()
				const { attrs } = await answerNext(sock, ws, node => isDigestQuery(node) && !answered.has(node.attrs.id!), [
					digest
				])
				answered.add(attrs.id!)
				await checking
				return { reads: get.mock.calls.length, saves: saved.mock.calls.length }
			}

			expect(await check()).toEqual({ reads: 1, saves: 1 })
			expect(state.creds.lastPreKeyMatch).toMatchObject({ newestPreKeyId: INITIAL_PREKEY_COUNT })
			expect(await check()).toEqual({ reads: 0, saves: 0 })

			const again = sock.uploadPreKeys()
			await answerNext(sock, ws, node => isPreKeyUpload(node) && node.attrs.id !== upload.attrs.id)
			await again
			expect(state.creds.lastPreKeyMatch).toBeUndefined()
		})

		it('repairs with a batch of its own after an upload that is already on its way', async () => {
			const { sock, ws, state } = await setup()

			const uploading = sock.uploadPreKeys()
			const repairing = sock.digestKeyBundle()
			await answerNext(sock, ws, isDigestQuery, notFound)
			const first = await answerNext(sock, ws, isPreKeyUpload)
			await uploading
			expect(uploadedKeys(first).map(({ id }) => id)).toEqual(
				Array.from({ length: INITIAL_PREKEY_COUNT }, (_, i) => i + 1)
			)
			expect(state.creds.lastPreKeyRepairTimestamp).toBeUndefined()

			const second = await answerNext(sock, ws, node => isPreKeyUpload(node) && node.attrs.id !== first.attrs.id)
			await repairing
			const [{ id: firstId } = { id: 0 }, ...others] = uploadedKeys(second)
			expect(firstId).toBeGreaterThan(INITIAL_PREKEY_COUNT)
			expect(others).toHaveLength(INITIAL_PREKEY_COUNT - 1)
			expect(state.creds).toMatchObject({
				nextPreKeyId: firstId + INITIAL_PREKEY_COUNT,
				firstUnuploadedPreKeyId: firstId + INITIAL_PREKEY_COUNT,
				lastPreKeyRepairTimestamp: expect.any(Number)
			})
		})

		it('repairs from a random ID when a key of the waiting batch is missing', async () => {
			const { sock, ws, state } = await setup()
			const waiting = Object.fromEntries(idsFrom(1, INITIAL_PREKEY_COUNT).map(id => [id, state.creds.noiseKey]))
			delete waiting[5]
			await state.keys.set({ 'pre-key': waiting })
			Object.assign(state.creds, { nextPreKeyId: INITIAL_PREKEY_COUNT + 1, firstUnuploadedPreKeyId: 1 })

			const repairing = sock.digestKeyBundle()
			await answerNext(sock, ws, isDigestQuery, notFound)
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await repairing

			const [firstId, ...others] = uploadedKeys(upload).map(({ id }) => id)
			// another process that repairs would start at the next ID as well
			expect(firstId).toBeGreaterThan(INITIAL_PREKEY_COUNT + 1)
			expect(others).toEqual(idsFrom(firstId! + 1, INITIAL_PREKEY_COUNT - 1))
		})

		it.each(['made', 'saved'])('repairs with a signed key that changed while the keys are %s', async moment => {
			const { sock, ws, state } = await setup()
			const signedPreKey = signedKeyPair(state.creds.signedIdentityKey, 77)
			const get = state.keys.get.bind(state.keys)
			const set = state.keys.set.bind(state.keys)
			jest.spyOn(state.keys, 'get').mockImplementation((type, ids) => {
				if (type === 'pre-key' && moment === 'made') sock.ev.emit('creds.update', { signedPreKey })
				return get(type, ids)
			})
			jest.spyOn(state.keys, 'set').mockImplementation(async data => {
				await set(data)
				if (data['pre-key'] && moment === 'saved') sock.ev.emit('creds.update', { signedPreKey })
			})

			const repairing = sock.digestKeyBundle()
			await answerNext(sock, ws, isDigestQuery, notFound)
			// the changed key is still current when the first try fails, so the repair goes on
			const failed = await answerNext(sock, ws, isPreKeyUpload, [
				{ tag: 'error', attrs: { code: '500', text: 'internal' } }
			])
			// another try has the same ID, so it is found by its place
			const uploads = async () => (await sentNodes(ws)).filter(isPreKeyUpload)
			for (const deadline = Date.now() + 10_000; Date.now() < deadline && (await uploads()).length < 2; ) {
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			const [, upload] = await uploads()
			await answerNext(sock, ws, isPreKeyUpload)
			await repairing
			for (const node of [failed, upload!]) {
				const id = getBinaryNodeChild(getBinaryNodeChild(node, 'skey'), 'id')!.content as Uint8Array
				expect(Buffer.from(id).readUIntBE(0, 3)).toBe(77)
			}

			expect(state.creds.lastPreKeyRepairTimestamp).toEqual(expect.any(Number))
		})

		it.each([
			['stops the retries of a repair', [{ tag: 'error', attrs: { code: '500', text: 'internal' } }]],
			['does not start the wait after a repair', undefined]
		])('%s when the signed key changed during the upload', async (_, answer) => {
			const { sock, ws, state } = await setup()

			const repairing = sock.digestKeyBundle().catch((err: unknown) => err)
			await answerNext(sock, ws, isDigestQuery, notFound)
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				if ((await sentNodes(ws)).some(isPreKeyUpload)) break
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			sock.ev.emit('creds.update', { signedPreKey: signedKeyPair(state.creds.signedIdentityKey, 77) })
			await answerNext(sock, ws, isPreKeyUpload, answer)
			// a retry would come after a second
			const result = await Promise.race([repairing, new Promise(resolve => setTimeout(resolve, 3000, 'still trying'))])
			expect((await sentNodes(ws)).filter(isPreKeyUpload)).toHaveLength(1)
			if (answer) expect(result).toMatchObject({ message: 'internal' })
			else expect(result).toBeUndefined()
			expect(state.creds.lastPreKeyRepairTimestamp).toBeUndefined()
		})

		it('leaves the repair to the new connection when the old one ended while the keys were saved', async () => {
			const { sock, ws, state } = await setup()
			const set = state.keys.set.bind(state.keys)
			jest.spyOn(state.keys, 'set').mockImplementation(async data => {
				await set(data)
				if (!data['pre-key']) return
				await sock.disconnect()
				void sock.connect().catch(() => {})
			})

			const failure = expect(sock.digestKeyBundle()).rejects.toThrow('connection changed')
			await answerNext(sock, ws, isDigestQuery, notFound)
			await failure
			expect((await sentNodes(ws)).filter(isPreKeyUpload)).toEqual([])
			expect(state.creds.lastPreKeyRepairTimestamp).toBeUndefined()
		})

		it('sends the keys of a repair that failed again, and waits only after one that worked', async () => {
			const { sock, ws, state } = await setup()

			const failing = sock.digestKeyBundle()
			const failure = expect(failing).rejects.toThrow('socket closed mid-upload')
			const { attrs } = await answerNext(sock, ws, isDigestQuery, notFound)
			ws.open = false
			await failure
			const { firstUnuploadedPreKeyId, nextPreKeyId, lastPreKeyRepairTimestamp } = state.creds
			expect(nextPreKeyId - firstUnuploadedPreKeyId).toBe(INITIAL_PREKEY_COUNT)
			expect(lastPreKeyRepairTimestamp).toBeUndefined()

			ws.open = true
			const repairing = sock.digestKeyBundle()
			await answerNext(sock, ws, node => isDigestQuery(node) && node.attrs.id !== attrs.id, notFound)
			const upload = await answerNext(sock, ws, isPreKeyUpload)
			await repairing
			expect(uploadedKeys(upload)[0]!.id).toBe(firstUnuploadedPreKeyId)
			expect(state.creds).toMatchObject({ nextPreKeyId, lastPreKeyRepairTimestamp: expect.any(Number) })
		})
	})
})
