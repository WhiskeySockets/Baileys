import { jest } from '@jest/globals'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { setImmediate } from 'node:timers'
import { tmpdir } from 'os'
import { join } from 'path'
import { useMultiFileAuthState } from '../..'

/**
 * Creates a temporary, isolated authentication state for tests.
 * This prevents tests from interfering with each other or with a real session.
 * @returns An object with the authentication state and a cleanup function.
 */
export const makeSession = async () => {
	// Create a temporary directory for the session files
	const dir = join(tmpdir(), `baileys-test-session-${Date.now()}-${randomUUID()}`)
	await fs.mkdir(dir, { recursive: true })

	// Use the multi-file auth state with the temporary directory
	const { state, saveCreds } = await useMultiFileAuthState(dir)

	/** how many reads and saves are running */
	let running = 0
	const counted =
		(call: (...args: never[]) => unknown) =>
		async (...args: never[]) => {
			running++
			try {
				return await call(...args)
			} finally {
				running--
			}
		}

	state.keys.get = counted(state.keys.get) as typeof state.keys.get
	state.keys.set = counted(state.keys.set) as typeof state.keys.set

	return {
		state,
		saveCreds: counted(saveCreds) as typeof saveCreds,
		/**
		 * Waits for the keys that are still being saved, then removes the temporary session files.
		 * Call this at the end of your test, after the socket has ended.
		 */
		clear: async () => {
			// A socket can end before its keys are saved. What it has read is often saved right after, so this goes on until
			// nothing has been running for two turns of the event loop.
			for (let quiet = 0; quiet < 2; quiet = running ? 0 : quiet + 1) {
				await new Promise<void>(resolve => setImmediate(resolve))
			}

			// Not tried again: a save that starts even later should fail the test
			await fs.rm(dir, { recursive: true, force: true })
		}
	}
}

export const mockWebSocket = () => {
	jest.mock('../../Socket/Client/websocket', () => {
		return {
			WebSocketClient: jest.fn().mockImplementation(() => ({
				connect: jest.fn(() => Promise.resolve()),
				close: jest.fn(),
				on: jest.fn(),
				off: jest.fn(),
				removeAllListeners: jest.fn(),
				emit: jest.fn(),
				send: jest.fn(),
				isOpen: true
			}))
		}
	})
}
