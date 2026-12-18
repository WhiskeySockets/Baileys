import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { test } from 'node:test'
import { createUdpDialer } from '../src/relay/udp.ts'

test('moves engine packets to the relay and its answers back, unwrapped', async () => {
	const relay = createSocket('udp4')
	relay.bind(0, '127.0.0.1')
	await once(relay, 'listening')
	relay.on('message', (message, from) =>
		relay.send(Buffer.concat([Buffer.from([0x01, 0x03]), message.subarray(2)]), from.port, from.address)
	)

	const received: Uint8Array[] = []
	let closed: string | undefined | null = null
	const channel = await createUdpDialer()(
		{ ip: '127.0.0.1', port: relay.address().port, iceUfrag: 'unused', icePwd: 'unused' },
		{ onPacket: packet => received.push(packet), onClose: reason => (closed = reason) }
	)

	const allocate = Uint8Array.from([0x00, 0x03, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42])
	const [sent] = await Promise.all([once(relay, 'message'), channel.send(allocate)])
	assert.deepEqual([...sent[0]], [...allocate])
	await new Promise(resolve => setTimeout(resolve, 50))
	assert.deepEqual([...received[0]!], [0x01, 0x03, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42])
	assert.equal(channel.bufferedAmount?.(), 0)

	channel.close()
	assert.equal(closed, undefined)
	relay.close()
})

test('fails the dial on a port the socket cannot use', async () => {
	await assert.rejects(
		createUdpDialer()({ ip: '127.0.0.1', port: 0, iceUfrag: 'u', icePwd: 'p' }, { onPacket() {}, onClose() {} })
	)
})
