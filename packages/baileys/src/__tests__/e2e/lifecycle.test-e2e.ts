import { jest } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { Agent } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P from 'pino'
import makeWASocket, { bindWaitForEvent, type ConnectionState, useMultiFileAuthState } from '../../index'
import { postQrToMockPhone } from './helpers/mock-phone'

jest.setTimeout(90_000)

const SOCKET_URL = process.env.SOCKET_URL ?? 'wss://127.0.0.1:8080/ws/chat'
const ADV_SECRET_KEY = process.env.ADV_SECRET_KEY ?? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
/** Bartender's Noise root: SHA-256("mock_root_key"), as in helpers/test-client.ts */
const NOISE_ROOT_PUBLIC_KEY =
	process.env.NOISE_ROOT_PUBLIC_KEY ?? '705e3c5b8de052e7b646ffd569fe6f7984d3f24b45ed4b3a21ff715d303ecf73'

describe('socket lifecycle (autoConnect: false) against the mock server', () => {
	const authDir = join(tmpdir(), `baileys-e2e-lifecycle-${randomUUID()}`)
	let sock: ReturnType<typeof makeWASocket> | undefined
	let pendingSave = Promise.resolve()

	afterAll(async () => {
		await sock?.destroy()
		await pendingSave
		await rm(authDir, { recursive: true, force: true })
	})

	test('one connect() pairs, survives the 515 restart, and the same socket reconnects after disconnect()', async () => {
		const { state, saveCreds } = await useMultiFileAuthState(authDir)
		state.creds.advSecretKey = ADV_SECRET_KEY
		const agent = new Agent({ rejectUnauthorized: false })

		sock = makeWASocket({
			auth: state,
			autoConnect: false,
			waWebSocketUrl: SOCKET_URL,
			noiseCertificateRoot: { publicKey: Buffer.from(NOISE_ROOT_PUBLIC_KEY, 'hex') },
			pushName: `baileys-e2e-lifecycle-${randomUUID()}`,
			logger: P({ level: 'warn' }),
			agent,
			fetchAgent: agent
		})

		const updates: Partial<ConnectionState>[] = []
		let scanned = false
		sock.ev.on('creds.update', () => {
			pendingSave = pendingSave.then(saveCreds)
		})
		sock.ev.on('connection.update', update => {
			updates.push(update)
			if (update.qr && !scanned) {
				scanned = true
				void postQrToMockPhone(SOCKET_URL, update.qr)
			}
		})

		expect(sock.status).toBe('idle')
		expect(sock.user).toBeUndefined()

		// QR, pairing, the server's restart request (515) and the login on the new connection
		await sock.connect()
		expect(sock.status).toBe('open')
		expect(sock.user?.id).toBeTruthy()
		const restarted = updates.find(
			u =>
				u.connection === 'close' &&
				(u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode === 515
		)
		expect(restarted?.lastDisconnect?.initiatedBy).toBe('server')

		await sock.disconnect()
		expect(sock.status).toBe('closed')
		expect(updates.at(-1)?.lastDisconnect?.initiatedBy).toBe('local')

		// same socket, same listeners, saved creds: logs straight back in
		await sock.connect()
		expect(sock.status).toBe('open')

		const echo = `lifecycle ${Date.now()}`
		const sent = await sock.sendMessage(sock.user!.id, { text: echo })
		expect(sent?.key.id).toBeTruthy()

		if (!state.creds.myAppStateKeyId) {
			await bindWaitForEvent(sock.ev, 'creds.update')(async update => !!update.myAppStateKeyId, 15_000)
		}

		await sock.updateProfileName('Rust app-state round trip')
		const { critical_block: appState } = await state.keys.get('app-state-sync-version', ['critical_block'])
		expect(appState?.version).toBeGreaterThan(1)
		expect(appState?.hash).toHaveLength(128)

		await sock.destroy()
		expect(sock.status).toBe('destroyed')
		await expect(sock.connect()).rejects.toThrow('destroyed')
	})
})
