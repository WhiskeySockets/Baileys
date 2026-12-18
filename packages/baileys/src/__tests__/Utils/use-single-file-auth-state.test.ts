import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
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
		expect(written['lid-mappinga']).toBe('b')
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
