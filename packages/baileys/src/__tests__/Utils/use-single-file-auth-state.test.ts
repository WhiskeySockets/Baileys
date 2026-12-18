import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { useSingleFileAuthState } from '../../Utils/use-single-file-auth-state'

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('useSingleFileAuthState', () => {
	let dir: string
	let file: string

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'baileys-single-file-auth-'))
		file = join(dir, 'auth.json')
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('creates fresh creds for a missing file and persists them on saveCreds', async () => {
		const { state, saveCreds } = await useSingleFileAuthState(file)
		expect(state.creds.registrationId).toBeGreaterThanOrEqual(0)
		state.creds.advSecretKey = 'sentinel-secret'
		await saveCreds()

		const reopened = await useSingleFileAuthState(file)
		expect(reopened.state.creds.advSecretKey).toBe('sentinel-secret')
		expect(reopened.state.creds.registrationId).toBe(state.creds.registrationId)
	})

	it('round-trips signal keys, including buffers and deletions', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		await state.keys.set({
			session: { '1234.1': new Uint8Array([1, 2, 3]) },
			'pre-key': { '7': { public: new Uint8Array([4]), private: new Uint8Array([5]) } },
			'lid-mapping': { '1234@s.whatsapp.net': '5678@lid' }
		})
		await flush()

		const reopened = await useSingleFileAuthState(file)
		const sessions = await reopened.state.keys.get('session', ['1234.1', 'missing'])
		expect(Buffer.from(sessions['1234.1']!)).toEqual(Buffer.from([1, 2, 3]))
		expect(sessions.missing).toBeUndefined()
		const preKeys = await reopened.state.keys.get('pre-key', ['7'])
		expect(Buffer.from(preKeys['7']!.public)).toEqual(Buffer.from([4]))

		await reopened.state.keys.set({ session: { '1234.1': null } })
		await reopened.flush()
		const again = await useSingleFileAuthState(file)
		expect(await again.state.keys.get('session', ['1234.1'])).toEqual({})
	})

	it('revives app-state-sync-key records through the protobuf codec', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		await state.keys.set({ 'app-state-sync-key': { abc: { keyData: new Uint8Array([9, 8, 7]) } } })
		await flush()

		const reopened = await useSingleFileAuthState(file)
		const keys = await reopened.state.keys.get('app-state-sync-key', ['abc'])
		expect(Buffer.from(keys.abc!.keyData!)).toEqual(Buffer.from([9, 8, 7]))
	})

	it('debounces flushes from keys.set', async () => {
		const { state } = await useSingleFileAuthState(file, { flushDelayMs: 40 })
		await state.keys.set({ 'lid-mapping': { a: 'b' } })
		await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })

		await delay(90)
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written['lid-mapping:a']).toBe('b')
	})

	it('moves a corrupt file aside and starts fresh', async () => {
		await writeFile(file, '{ "creds": torn')
		const { state, saveCreds } = await useSingleFileAuthState(file)
		expect(state.creds.advSecretKey).toBeTruthy()
		expect(await readFile(`${file}.corrupt`, 'utf-8')).toBe('{ "creds": torn')

		await saveCreds()
		const reopened = await useSingleFileAuthState(file)
		expect(reopened.state.creds.registrationId).toBe(state.creds.registrationId)
	})

	it('treats a JSON document that is not an object as corrupt', async () => {
		await writeFile(file, '["not", "an", "object"]')
		const { state } = await useSingleFileAuthState(file)
		expect(state.creds.registrationId).toBeGreaterThanOrEqual(0)
		expect(await readFile(`${file}.corrupt`, 'utf-8')).toBe('["not", "an", "object"]')
	})

	it('throws when the path is a directory', async () => {
		await expect(useSingleFileAuthState(dir)).rejects.toThrow('not a file')
	})

	it('flushes a previous owner before a reopen reads the file', async () => {
		const first = await useSingleFileAuthState(file, { flushDelayMs: 60_000 })
		await first.state.keys.set({ 'lid-mapping': { pn: 'lid' } })

		// No explicit flush: opening the same file again must not lose the
		// pending debounced write.
		const second = await useSingleFileAuthState(file)
		expect(await second.state.keys.get('lid-mapping', ['pn'])).toEqual({ pn: 'lid' })
	})

	it('clear removes keys but keeps creds', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		state.creds.advSecretKey = 'keep-me'
		await state.keys.set({ session: { a: new Uint8Array([1]) } })
		await state.keys.clear!()
		await flush()

		const reopened = await useSingleFileAuthState(file)
		expect(reopened.state.creds.advSecretKey).toBe('keep-me')
		expect(await reopened.state.keys.get('session', ['a'])).toEqual({})
	})

	it('rejects a reopen when the previous owner flush fails, then retries it', async () => {
		const first = await useSingleFileAuthState(file, { flushDelayMs: 60_000 })
		await first.state.keys.set({ 'lid-mapping': { pn: 'lid' } })

		// A directory where the temp file goes makes the handoff flush fail.
		await mkdir(`${file}.temp`)
		await expect(useSingleFileAuthState(file)).rejects.toThrow()
		await rm(`${file}.temp`, { recursive: true, force: true })

		const second = await useSingleFileAuthState(file)
		expect(await second.state.keys.get('lid-mapping', ['pn'])).toEqual({ pn: 'lid' })
	})

	it('keeps the auth file at 0600, including over a pre-existing temp file', async () => {
		if (process.platform === 'win32') return
		await writeFile(`${file}.temp`, 'stale', { mode: 0o644 })
		await chmod(`${file}.temp`, 0o644)

		const { saveCreds } = await useSingleFileAuthState(file)
		await saveCreds()
		expect((await stat(file)).mode & 0o777).toBe(0o600)

		await writeFile(`${file}.temp`, 'stale', { mode: 0o666 })
		await chmod(`${file}.temp`, 0o666)
		await saveCreds()
		expect((await stat(file)).mode & 0o777).toBe(0o600)
	})

	it('separates record type from ID when the ID resembles another type', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		await state.keys.set({
			'sender-key': { '-memoryx': new Uint8Array([1]) },
			'sender-key-memory': { x: { '1234@s.whatsapp.net': true } }
		})
		await flush()

		const reopened = await useSingleFileAuthState(file)
		const senderKeys = await reopened.state.keys.get('sender-key', ['-memoryx'])
		expect(Buffer.from(senderKeys['-memoryx']!)).toEqual(Buffer.from([1]))
		expect(await reopened.state.keys.get('sender-key-memory', ['x'])).toEqual({
			x: { '1234@s.whatsapp.net': true }
		})

		const senderKeyIds: string[] = []
		for await (const id of reopened.state.keys.listIds!('sender-key')) senderKeyIds.push(id)
		expect(senderKeyIds).toEqual(['-memoryx'])
		const memoryIds: string[] = []
		for await (const id of reopened.state.keys.listIds!('sender-key-memory')) memoryIds.push(id)
		expect(memoryIds).toEqual(['x'])
	})

	it('migrates legacy type-prefixed keys on open and persists the new form', async () => {
		await writeFile(
			file,
			JSON.stringify({
				creds: { registrationId: 42, advSecretKey: 'legacy-secret' },
				'lid-mappingpn': 'lid',
				'sender-key-memorygroup@g.us': { '1234@s.whatsapp.net': true },
				'sender-keygroup::addr': { type: 'Buffer', data: [7] },
				unknownFutureKey: 'kept'
			})
		)

		const { state, flush } = await useSingleFileAuthState(file)
		expect(state.creds.advSecretKey).toBe('legacy-secret')
		expect(await state.keys.get('lid-mapping', ['pn'])).toEqual({ pn: 'lid' })
		expect(await state.keys.get('sender-key-memory', ['group@g.us'])).toEqual({
			'group@g.us': { '1234@s.whatsapp.net': true }
		})
		const senderKeys = await state.keys.get('sender-key', ['group::addr'])
		expect(Buffer.from(senderKeys['group::addr']!)).toEqual(Buffer.from([7]))

		await state.keys.set({ 'lid-mapping': { pn2: 'lid2' } })
		await flush()
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written['lid-mapping:pn']).toBe('lid')
		expect(written['sender-key-memory:group@g.us']).toEqual({ '1234@s.whatsapp.net': true })
		expect(written['lid-mappingpn']).toBeUndefined()
		expect(written['sender-key-memorygroup@g.us']).toBeUndefined()
		expect(written.unknownFutureKey).toBe('kept')
	})

	it('lists ids per type without mixing prefix-colliding types', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		await state.keys.set({
			'sender-key': { 'group::addr': new Uint8Array([1]) },
			'sender-key-memory': { 'group@g.us': { '1234@s.whatsapp.net': true } }
		})

		const senderKeyIds: string[] = []
		for await (const id of state.keys.listIds!('sender-key')) senderKeyIds.push(id)
		expect(senderKeyIds).toEqual(['group::addr'])

		const entries: (readonly [string, unknown])[] = []
		for await (const entry of state.keys.list!('sender-key-memory')) entries.push(entry)
		expect(entries).toEqual([['group@g.us', { '1234@s.whatsapp.net': true }]])
		await flush()
	})
})
