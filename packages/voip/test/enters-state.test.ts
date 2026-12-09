import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CallStatus } from '../src/call.js'
import { AudioPlayerStatus, createAudioPlayer } from '../src/player.js'
import { entersState } from '../src/util.js'
import { createCall } from './fake-wasm.js'

test('entersState resolves immediately when already in the state', async () => {
	const { call } = createCall('outgoing')
	assert.equal(await entersState(call, CallStatus.Offering, 1), call)
	const player = createAudioPlayer()
	assert.equal(await entersState(player, AudioPlayerStatus.Idle, 1), player)
})

test('entersState resolves on the transition', async () => {
	const { call, wasm } = createCall('outgoing')
	const waiting = entersState(call, CallStatus.Ringing, 1_000)
	wasm.currentPhase = 'ringing'
	call.refresh()
	assert.equal(await waiting, call)
})

test('entersState rejects on timeout', async () => {
	const { call } = createCall('outgoing')
	await assert.rejects(entersState(call, CallStatus.Active, 20), { name: 'AbortError' })
	assert.equal(call.listenerCount(CallStatus.Active), 0, 'the listener is removed')
})

test('entersState rejects when the signal aborts', async () => {
	const { call } = createCall('outgoing')
	const controller = new AbortController()
	const waiting = entersState(call, CallStatus.Active, controller.signal)
	controller.abort()
	await assert.rejects(waiting, { name: 'AbortError' })
})

test('entersState rejects when the target emits error first', async () => {
	const { call, wasm } = createCall('outgoing')
	const waiting = entersState(call, CallStatus.Active, 1_000)
	wasm.events.push({ type: 'relayAllocateTimedOut' })
	await assert.rejects(waiting, /relayAllocateTimedOut/)
})
