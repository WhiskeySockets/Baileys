import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'fs/promises'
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

	it('does not overwrite an earlier corrupt backup', async () => {
		await writeFile(`${file}.corrupt`, 'first backup')
		await writeFile(`${file}.corrupt.1`, 'second backup')
		await writeFile(file, '{ "creds": torn again')

		const { state } = await useSingleFileAuthState(file)
		expect(state.creds.registrationId).toBeGreaterThanOrEqual(0)
		expect(await readFile(`${file}.corrupt`, 'utf-8')).toBe('first backup')
		expect(await readFile(`${file}.corrupt.1`, 'utf-8')).toBe('second backup')
		expect(await readFile(`${file}.corrupt.2`, 'utf-8')).toBe('{ "creds": torn again')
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

	it('keeps the previous owner registered after a failed reopen', async () => {
		const first = await useSingleFileAuthState(file, { flushDelayMs: 60_000 })
		await first.state.keys.set({ 'lid-mapping': { pn: 'lid' } })

		// The reopen fails during the handoff flush and is never returned,
		// so it must not take ownership from the first instance.
		await mkdir(`${file}.temp`)
		await expect(useSingleFileAuthState(file)).rejects.toThrow()
		await rm(`${file}.temp`, { recursive: true, force: true })

		// The first instance lands its pending write, then accepts another
		// key; the next reopen must flush that key instead of reading the
		// stale snapshot.
		await first.flush()
		await first.state.keys.set({ 'lid-mapping': { pn2: 'lid2' } })

		const second = await useSingleFileAuthState(file)
		expect(await second.state.keys.get('lid-mapping', ['pn', 'pn2'])).toEqual({ pn: 'lid', pn2: 'lid2' })
	})

	it('migrates a legacy leading-colon ID in a legacy file', async () => {
		await writeFile(
			file,
			JSON.stringify({
				creds: { registrationId: 42, advSecretKey: 'legacy-secret' },
				// Legacy form: the session record ID is ':foo'. The plain
				// legacy key below is what identifies the file as legacy.
				'session:foo': { type: 'Buffer', data: [7] },
				'lid-mappingpn': 'lid'
			})
		)

		const { state, flush } = await useSingleFileAuthState(file)
		const sessions = await state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(sessions[':foo']!)).toEqual(Buffer.from([7]))
		expect(sessions.foo).toBeUndefined()
		const sessionIds: string[] = []
		for await (const id of state.keys.listIds!('session')) sessionIds.push(id)
		expect(sessionIds).toEqual([':foo'])

		await state.keys.set({ 'lid-mapping': { pn2: 'lid2' } })
		await flush()
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written.__formatVersion).toBe(2)
		expect(written['session::foo']).toEqual({ type: 'Buffer', data: 'Bw==' })
		expect(written['session:foo']).toBeUndefined()

		const reopened = await useSingleFileAuthState(file)
		const reopenedSessions = await reopened.state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(reopenedSessions[':foo']!)).toEqual(Buffer.from([7]))
		expect(reopenedSessions.foo).toBeUndefined()
	})

	it('reads an unmarked new-format file as new-format', async () => {
		// Written by the format 2 writer before the marker existed: no
		// legacy-form key, so 'session:foo' is the record with ID 'foo'.
		await writeFile(
			file,
			JSON.stringify({
				creds: { registrationId: 42, advSecretKey: 'secret' },
				'session:foo': { type: 'Buffer', data: [7] },
				'lid-mapping:pn': 'lid'
			})
		)

		const { state, flush } = await useSingleFileAuthState(file)
		const sessions = await state.keys.get('session', ['foo', ':foo'])
		expect(Buffer.from(sessions.foo!)).toEqual(Buffer.from([7]))
		expect(sessions[':foo']).toBeUndefined()
		expect(await state.keys.get('lid-mapping', ['pn'])).toEqual({ pn: 'lid' })

		// The next flush stamps the marker without changing the records.
		await state.keys.set({ 'lid-mapping': { pn2: 'lid2' } })
		await flush()
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written.__formatVersion).toBe(2)
		expect(written['session:foo']).toEqual({ type: 'Buffer', data: 'Bw==' })

		const reopened = await useSingleFileAuthState(file)
		expect(Buffer.from((await reopened.state.keys.get('session', ['foo'])).foo!)).toEqual(Buffer.from([7]))
	})

	it('round-trips leading-colon and plain IDs once the marker is written', async () => {
		const { state, flush } = await useSingleFileAuthState(file)
		await state.keys.set({
			session: { ':foo': new Uint8Array([1]), foo: new Uint8Array([2]) }
		})
		await flush()

		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written.__formatVersion).toBe(2)
		expect(written['session::foo']).toEqual({ type: 'Buffer', data: 'AQ==' })
		expect(written['session:foo']).toEqual({ type: 'Buffer', data: 'Ag==' })

		const reopened = await useSingleFileAuthState(file)
		const sessions = await reopened.state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(sessions[':foo']!)).toEqual(Buffer.from([1]))
		expect(Buffer.from(sessions.foo!)).toEqual(Buffer.from([2]))
		const sessionIds: string[] = []
		for await (const id of reopened.state.keys.listIds!('session')) sessionIds.push(id)
		expect(sessionIds.sort()).toEqual([':foo', 'foo'])

		// Clearing keys keeps the marker, so the file stays identified.
		await reopened.state.keys.clear!()
		await reopened.flush()
		const cleared = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(cleared.__formatVersion).toBe(2)
		expect(cleared['session:foo']).toBeUndefined()
		expect(cleared['session::foo']).toBeUndefined()
	})
	it('reads an ambiguous markerless file by the explicit fileFormat option', async () => {
		// Identical contents: a legacy file whose only record ID starts with
		// a colon, or an unmarked current file whose record ID does not.
		const contents = JSON.stringify({
			creds: { registrationId: 42, advSecretKey: 'secret' },
			'session:foo': { type: 'Buffer', data: [7] }
		})
		const legacyFile = join(dir, 'legacy.json')
		await writeFile(legacyFile, contents)
		const legacy = await useSingleFileAuthState(legacyFile, { fileFormat: 'legacy' })
		const legacySessions = await legacy.state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(legacySessions[':foo']!)).toEqual(Buffer.from([7]))
		expect(legacySessions.foo).toBeUndefined()
		await legacy.state.keys.set({ 'lid-mapping': { pn: 'lid' } })
		await legacy.flush()
		const written = JSON.parse(await readFile(legacyFile, 'utf-8')) as Record<string, unknown>
		expect(written.__formatVersion).toBe(2)
		expect(written['session::foo']).toEqual({ type: 'Buffer', data: 'Bw==' })
		expect(written['session:foo']).toBeUndefined()

		const currentFile = join(dir, 'current.json')
		await writeFile(currentFile, contents)
		const current = await useSingleFileAuthState(currentFile, { fileFormat: 'current' })
		const currentSessions = await current.state.keys.get('session', ['foo', ':foo'])
		expect(Buffer.from(currentSessions.foo!)).toEqual(Buffer.from([7]))
		expect(currentSessions[':foo']).toBeUndefined()
		// Flush before cleanup: the stated reading stamps the marker, and
		// no debounce timer is left to write into the removed directory.
		await current.flush()
		const currentWritten = JSON.parse(await readFile(currentFile, 'utf-8')) as Record<string, unknown>
		expect(currentWritten.__formatVersion).toBe(2)
		expect(currentWritten['session:foo']).toEqual({ type: 'Buffer', data: 'Bw==' })
	})

	it('leaves an ambiguous markerless file untouched when opened without fileFormat and unchanged', async () => {
		const contents = JSON.stringify({
			creds: { registrationId: 42, advSecretKey: 'secret' },
			'session:foo': { type: 'Buffer', data: [7] }
		})
		await writeFile(file, contents)
		const first = await useSingleFileAuthState(file, { flushDelayMs: 20 })
		expect(Buffer.from((await first.state.keys.get('session', ['foo'])).foo!)).toEqual(Buffer.from([7]))
		await first.flush()
		await delay(60)
		// No marker was stamped by the open, the explicit flush, or the
		// debounce window, so the legacy reading is still available.
		expect(await readFile(file, 'utf-8')).toBe(contents)

		const legacy = await useSingleFileAuthState(file, { fileFormat: 'legacy' })
		const sessions = await legacy.state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(sessions[':foo']!)).toEqual(Buffer.from([7]))
		expect(sessions.foo).toBeUndefined()
		await legacy.flush()
	})

	it('bounds debounced flush retries and still rejects an explicit flush', async () => {
		const errors: unknown[] = []
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: (...args: unknown[]) => errors.push(args)
		}
		const { state, flush } = await useSingleFileAuthState(file, { flushDelayMs: 10, logger })
		await state.keys.set({ 'lid-mapping': { pn: 'lid' } })
		// A directory where the temp file goes makes every flush fail.
		await mkdir(`${file}.temp`)
		await expect(flush()).rejects.toThrow()
		await delay(250)
		const attempts = errors.length
		expect(attempts).toBeGreaterThan(0)
		expect(attempts).toBeLessThanOrEqual(5)
		await delay(120)
		expect(errors).toHaveLength(attempts)

		// Once the failure clears, an explicit flush lands the state.
		await rm(`${file}.temp`, { recursive: true, force: true })
		await flush()
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written['lid-mapping:pn']).toBe('lid')
	})

	it('persists a legacy migration on an immediate flush with no other change', async () => {
		await writeFile(
			file,
			JSON.stringify({
				creds: { registrationId: 42, advSecretKey: 'secret' },
				'session:foo': { type: 'Buffer', data: [7] }
			})
		)

		const legacy = await useSingleFileAuthState(file, { fileFormat: 'legacy' })
		await legacy.flush()
		const written = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>
		expect(written.__formatVersion).toBe(2)
		expect(written['session::foo']).toEqual({ type: 'Buffer', data: 'Bw==' })
		expect(written['session:foo']).toBeUndefined()

		// The marker is on disk now, so reopening needs no fileFormat option
		// and the leading-colon ID survives.
		const reopened = await useSingleFileAuthState(file)
		const sessions = await reopened.state.keys.get('session', [':foo', 'foo'])
		expect(Buffer.from(sessions[':foo']!)).toEqual(Buffer.from([7]))
		expect(sessions.foo).toBeUndefined()
	})

	it('does not rewrite an already-current file on flush', async () => {
		await writeFile(
			file,
			JSON.stringify({
				creds: { registrationId: 42, advSecretKey: 'secret' },
				__formatVersion: 2,
				'session:foo': { type: 'Buffer', data: [7] }
			})
		)
		const past = new Date('2001-02-03T04:05:06Z')
		await utimes(file, past, past)

		const { flush } = await useSingleFileAuthState(file)
		await flush()
		expect((await stat(file)).mtime).toEqual(past)
	})
})
