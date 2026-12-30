import { mkdtemp, readdir, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'

describe('useMultiFileAuthState file locks', () => {
	let folder: string

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), 'baileys-locks-'))
	})

	afterEach(async () => {
		await rm(folder, { recursive: true, force: true })
	})

	it('writes one file in the order of the calls, also from two states of one folder', async () => {
		const first = await useMultiFileAuthState(folder)
		const second = await useMultiFileAuthState(folder)
		const writes = Array.from({ length: 40 }, (_, i) =>
			(i % 2 ? first : second).state.keys.set({ session: { peer: new Uint8Array([i]) } })
		)
		const read = first.state.keys.get('session', ['peer'])
		await Promise.all(writes)

		expect((await read).peer).toEqual(Buffer.from([39]))
		expect((await second.state.keys.get('session', ['peer'])).peer).toEqual(Buffer.from([39]))
		expect((await readdir(folder)).filter(name => name.endsWith('.tmp'))).toEqual([])
	})

	it('goes on after a failed write', async () => {
		const { state, saveCreds } = await useMultiFileAuthState(folder)
		const { me } = state.creds
		const circular: Record<string, unknown> = {}
		circular.self = circular
		state.creds.me = circular as never
		const failed = saveCreds()
		await expect(failed).rejects.toThrow()

		state.creds.me = me
		await Promise.all([saveCreds(), saveCreds()])
		expect(JSON.parse(await readFile(join(folder, 'creds.json'), 'utf8')).registrationId).toBe(
			state.creds.registrationId
		)
	})
})
