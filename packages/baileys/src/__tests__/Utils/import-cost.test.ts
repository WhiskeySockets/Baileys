import { expect, it, jest } from '@jest/globals'
import * as http from 'http'
import type { AuthenticationState } from '../../Types'

let httpImports = 0
jest.unstable_mockModule('http', () => {
	httpImports++
	return { ...http }
})

// Node loads all of undici for the first `Headers`, and also for `import 'http'`, which reads every export of the module.
// Bun does neither, and runs the factory of a mock when it is registered.
const itOnNode = process.versions.bun ? it.skip : it

itOnNode('starts a connection without what makes Node load undici', async () => {
	const RealHeaders = globalThis.Headers
	const headers = jest.fn()
	globalThis.Headers = class extends RealHeaders {
		constructor(init?: HeadersInit) {
			super(init)
			headers()
		}
	}

	try {
		const { default: makeWASocket, initAuthCreds } = await import('../../index')
		const auth: AuthenticationState = { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } }
		const sock = makeWASocket({ auth, waWebSocketUrl: 'ws://127.0.0.1:1' })
		sock.ev.on('connection.update', () => {})
		await sock.end(undefined)

		expect(httpImports).toBe(0)
		expect(headers).not.toHaveBeenCalled()

		await import('http')
		expect(httpImports).toBe(1)
	} finally {
		globalThis.Headers = RealHeaders
	}
})
