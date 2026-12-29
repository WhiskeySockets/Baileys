import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { signIn } from './client.mjs'

const connect = ev =>
	signIn({ default: () => ({ ev }), initAuthCreds: () => ({}), makeCacheableSignalKeyStore: keys => keys }, {})

const open = { connection: 'open' }
const drained = { receivedPendingNotifications: true }

test('sign-in waits for both readiness events in either order', async () => {
	for (const [first, second] of [
		[drained, open],
		[open, drained]
	]) {
		const ev = new EventEmitter()
		let ready = false
		const login = connect(ev).then(() => (ready = true))
		await new Promise(resolve => setImmediate(resolve))
		ev.emit('connection.update', first)
		await new Promise(resolve => setImmediate(resolve))
		assert.equal(ready, false)
		ev.emit('connection.update', second)
		await login
		assert.equal(ev.listenerCount('connection.update'), 0)
	}
})

test('sign-in stops listening when the connection closes', async () => {
	const ev = new EventEmitter()
	const login = connect(ev)
	await new Promise(resolve => setImmediate(resolve))
	ev.emit('connection.update', { connection: 'close' })
	await assert.rejects(login, /closed/)
	assert.equal(ev.listenerCount('connection.update'), 0)
})
