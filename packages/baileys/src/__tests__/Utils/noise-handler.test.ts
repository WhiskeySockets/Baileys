import { jest } from '@jest/globals'
import { NoiseSession } from 'baileys-core'
import { proto } from 'protococktail'
import { NOISE_WA_HEADER } from '../../Defaults'
import { Curve } from '../../Utils/crypto'
import { makeNoiseHandler } from '../../Utils/noise-handler'
import { releaseNoiseSession } from '../../Utils/noise-session-cleanup'
import { shouldUseNodeNoiseTransport } from '../../Utils/noise-transport'
import { encodeBinaryNode } from '../../WABinary'
import type { BinaryNode } from '../../WABinary/types'
import { ack, logger, makeServer } from '../fixtures/noise-server'

// Create a mock logger
const createMockLogger = () => ({
	child: jest.fn().mockReturnThis(),
	trace: jest.fn(),
	debug: jest.fn(),
	info: jest.fn(),
	warn: jest.fn(),
	error: jest.fn(),
	fatal: jest.fn(),
	level: 'trace'
})

// Helper to create a frame with length prefix
const createFrame = (payload: Buffer) => {
	const frame = Buffer.alloc(3 + payload.length)
	frame.writeUInt8(payload.length >> 16, 0)
	frame.writeUInt16BE(payload.length & 0xffff, 1)
	payload.copy(frame, 3)
	return frame
}

describe('Noise Handler', () => {
	describe('decodeFrame with multiple frames in buffer', () => {
		it('should process multiple unencrypted frames in single buffer', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			const payload1 = Buffer.from([1, 2, 3, 4, 5])
			const payload2 = Buffer.from([6, 7, 8, 9, 10])

			const frame1 = createFrame(payload1)
			const frame2 = createFrame(payload2)

			const combinedBuffer = Buffer.concat([frame1, frame2])

			const receivedFrames: Buffer[] = []
			const onFrame = (frame: Uint8Array | BinaryNode) => {
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			await handler.decodeFrame(combinedBuffer, onFrame)

			expect(receivedFrames).toHaveLength(2)
			expect(receivedFrames[0]).toEqual(payload1)
			expect(receivedFrames[1]).toEqual(payload2)
		})

		it('should handle frames split across multiple decodeFrame calls', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			const payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
			const frame = createFrame(payload)

			const receivedFrames: Buffer[] = []
			const onFrame = (frame: Uint8Array | BinaryNode) => {
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			// Split the frame across two calls
			const part1 = frame.slice(0, 5)
			const part2 = frame.slice(5)

			await handler.decodeFrame(part1, onFrame)
			expect(receivedFrames).toHaveLength(0)

			await handler.decodeFrame(part2, onFrame)
			expect(receivedFrames).toHaveLength(1)
			expect(receivedFrames[0]).toEqual(payload)
		})

		it('should correctly process frames when callback triggers async operations', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			const payload1 = Buffer.from([1, 2, 3])
			const payload2 = Buffer.from([4, 5, 6])

			const combinedBuffer = Buffer.concat([createFrame(payload1), createFrame(payload2)])

			const receivedFrames: Buffer[] = []
			const callbackOrder: number[] = []

			const onFrame = (frame: Uint8Array | BinaryNode) => {
				const frameNum = receivedFrames.length + 1
				callbackOrder.push(frameNum)
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			await handler.decodeFrame(combinedBuffer, onFrame)

			expect(receivedFrames).toHaveLength(2)
			expect(callbackOrder).toEqual([1, 2])
			expect(receivedFrames[0]).toEqual(payload1)
			expect(receivedFrames[1]).toEqual(payload2)
		})
	})

	describe('encrypted frame handling', () => {
		it('should encrypt and verify frame structure', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			await handler.finishInit()

			const payload = Buffer.from('test payload')
			const encoded = handler.encodeFrame(payload)

			expect(encoded.length).toBeGreaterThan(payload.length + 3)

			const encoded2 = handler.encodeFrame(Buffer.from('second payload'))
			expect(encoded2.slice(0, 3)).toEqual(Buffer.from([0, 0, encoded2.length - 3]))
		})

		it('should produce different ciphertext for same plaintext due to counter', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			await handler.finishInit()

			const payload = Buffer.from('same payload')

			const encrypted1 = handler.encrypt(payload)
			const encrypted2 = handler.encrypt(payload)
			const encrypted3 = handler.encrypt(payload)

			expect(encrypted1).not.toEqual(encrypted2)
			expect(encrypted2).not.toEqual(encrypted3)
			expect(encrypted1).not.toEqual(encrypted3)
		})
	})

	describe('race condition scenario - concurrent decodeFrame calls', () => {
		it('should handle concurrent decodeFrame calls without corrupting inBytes buffer', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			// Create multiple frames
			const payloads = Array.from({ length: 5 }, (_, i) => Buffer.from(`payload-${i}`))
			const frames = payloads.map(createFrame)

			const receivedFrames: Buffer[] = []
			const onFrame = (frame: Uint8Array | BinaryNode) => {
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			// Simulate concurrent calls (multiple WebSocket messages arriving rapidly)
			// This tests the shared inBytes buffer handling
			await Promise.all(frames.map(frame => handler.decodeFrame(frame, onFrame)))

			// All frames should be received
			expect(receivedFrames).toHaveLength(5)

			// Verify all payloads are present (order may vary due to concurrency)
			const receivedPayloads = receivedFrames.map(f => f.toString())
			payloads.forEach(p => {
				expect(receivedPayloads).toContain(p.toString())
			})
		})

		it('should maintain counter integrity with many frames in single buffer', async () => {
			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			// Create 10 frames to stress test the while loop
			const payloads = Array.from({ length: 10 }, (_, i) => Buffer.from(`frame-${i}-payload-data`))

			const combinedBuffer = Buffer.concat(payloads.map(createFrame))

			const receivedFrames: Buffer[] = []
			const onFrame = (frame: Uint8Array | BinaryNode) => {
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			await handler.decodeFrame(combinedBuffer, onFrame)

			expect(receivedFrames).toHaveLength(10)
			payloads.forEach((payload, i) => {
				expect(receivedFrames[i]).toEqual(payload)
			})
		})
	})

	describe('encrypted frame race condition', () => {
		it('should produce different ciphertext for same plaintext due to counter', async () => {
			// Verify that encryption uses incrementing counters

			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			await handler.finishInit()

			const payload1 = Buffer.from('message-1')
			const payload2 = Buffer.from('message-2')

			const encrypted1 = handler.encrypt(payload1)
			const encrypted2 = handler.encrypt(payload2)

			expect(encrypted1.length).toBe(payload1.length + 16) // +16 for GCM tag
			expect(encrypted2.length).toBe(payload2.length + 16)

			// The encrypted data should be different (different counters used)
			expect(encrypted1).not.toEqual(encrypted2)
		})

		it('should serialize concurrent decodeFrame calls (fix for race condition)', async () => {
			// This test verifies that the lock mechanism correctly serializes
			// concurrent decodeFrame calls, preventing race conditions

			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			const payload1 = Buffer.from('first')
			const payload2 = Buffer.from('second')
			const payload3 = Buffer.from('third')

			const frame1 = createFrame(payload1)
			const frame2 = createFrame(payload2)
			const frame3 = createFrame(payload3)

			const receivedOrder: string[] = []

			const onFrame = (frame: Uint8Array | BinaryNode) => {
				const content = Buffer.from(frame as Uint8Array).toString()
				receivedOrder.push(content)
			}

			// Start all three decodeFrame calls "simultaneously"
			// With the lock fix, they should be processed in order
			const p1 = handler.decodeFrame(frame1, onFrame)
			const p2 = handler.decodeFrame(frame2, onFrame)
			const p3 = handler.decodeFrame(frame3, onFrame)

			await Promise.all([p1, p2, p3])

			// With serialization, frames should be received in the order
			// the decodeFrame calls were made
			expect(receivedOrder).toHaveLength(3)
			expect(receivedOrder[0]).toBe('first')
			expect(receivedOrder[1]).toBe('second')
			expect(receivedOrder[2]).toBe('third')
		})

		it('should maintain frame order with interleaved partial frames after fix', async () => {
			// This test verifies that partial frames from different sources
			// are correctly reassembled when calls are serialized

			const keyPair = Curve.generateKeyPair()
			const logger = createMockLogger()

			const handler = makeNoiseHandler({
				keyPair,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: logger as any
			})

			// Create a single frame split into parts
			const payload = Buffer.from('complete-message-content')
			const frame = createFrame(payload)

			const part1 = frame.slice(0, 10)
			const part2 = frame.slice(10)

			const receivedFrames: Buffer[] = []
			const onFrame = (frame: Uint8Array | BinaryNode) => {
				receivedFrames.push(Buffer.from(frame as Uint8Array))
			}

			// With serialization, these should be processed in order
			// and the frame should be correctly reassembled
			await handler.decodeFrame(part1, onFrame)
			expect(receivedFrames).toHaveLength(0) // Not complete yet

			await handler.decodeFrame(part2, onFrame)
			expect(receivedFrames).toHaveLength(1)
			expect(receivedFrames[0]).toEqual(payload)
		})
	})

	describe.each(['node', 'wasm'])('Noise handler API on %s', backend => {
		const previous = process.env.BAILEYS_CORE_NOISE_BACKEND
		beforeEach(() => {
			process.env.BAILEYS_CORE_NOISE_BACKEND = backend
		})
		afterEach(() => {
			if (previous === undefined) delete process.env.BAILEYS_CORE_NOISE_BACKEND
			else process.env.BAILEYS_CORE_NOISE_BACKEND = previous
		})

		const create = () => makeNoiseHandler({ keyPair: Curve.generateKeyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger })

		it('keeps the public methods when spread, detached or wrapped', async () => {
			const handler = create()
			const copy = { ...handler }
			expect(Object.keys(copy)).toEqual([
				'isReady',
				'encrypt',
				'decrypt',
				'authenticate',
				'mixIntoKey',
				'finishInit',
				'processHandshake',
				'encodeFrame',
				'decodeFrame'
			])
			const { authenticate, mixIntoKey, finishInit, processHandshake, decodeFrame, encodeFrame, encrypt, decrypt } =
				copy
			expect(() => processHandshake(proto.HandshakeMessage.create(), Curve.generateKeyPair())).toThrow(
				'invalid noise server hello'
			)
			expect(() => authenticate(Buffer.alloc(1))).not.toThrow()
			expect(() => mixIntoKey(Buffer.alloc(32))).not.toThrow()
			handler.decodeFrame = (...args) => decodeFrame(...args)
			const seen: unknown[] = []
			await handler.decodeFrame(createFrame(Buffer.from([42])), value => seen.push(value))
			expect(seen).toEqual([new Uint8Array([42])])
			const ready = finishInit()
			expect(handler.isReady).toBe(false)
			await ready
			expect(handler.isReady).toBe(true)
			expect(copy.isReady).toBe(false)
			expect(encodeFrame(Buffer.alloc(1)).length).toBeGreaterThan(1)
			expect(encrypt(Buffer.alloc(1))).toHaveLength(17)
			expect(() => decrypt(Buffer.alloc(1))).toThrow('Decryption failed')
			expect(() => authenticate(Buffer.alloc(1))).not.toThrow()
			expect(() => mixIntoKey(Buffer.alloc(32))).toThrow('NoiseHandshake not initialized')
			await expect(finishInit()).rejects.toThrow('NoiseHandshake not initialized')
			expect(() => processHandshake(proto.HandshakeMessage.create(), Curve.generateKeyPair())).toThrow(
				'invalid noise server hello'
			)
			await releaseNoiseSession(handler)
		})

		it('queues a reentrant decode behind the next synchronous submission, even on throw', async () => {
			const handler = create()
			const seen: number[] = []
			const receive = (value: Uint8Array | BinaryNode) => {
				if (value instanceof Uint8Array) seen.push(value[0]!)
			}

			let nested: Promise<void> | undefined
			const first = handler.decodeFrame(createFrame(Buffer.from([1])), value => {
				receive(value)
				nested = handler.decodeFrame(createFrame(Buffer.from([3])), receive)
				throw new Error('failed callback')
			})
			const second = handler.decodeFrame(createFrame(Buffer.from([2])), receive)
			const inline = seen.slice()
			await expect(first).rejects.toThrow('failed callback')
			await second
			await nested
			expect(inline).toEqual([])
			expect(seen).toEqual([1, 2, 3])
			await releaseNoiseSession(handler)
		})

		it('closes behind a queued handover and refuses further frames', async () => {
			const handler = create()
			const frame = makeServer().send(encodeBinaryNode(ack(1)))
			const seen: unknown[] = []
			const ready = handler.finishInit()
			const received = handler.decodeFrame(frame, node => seen.push(node))
			await Promise.all([ready, received, releaseNoiseSession(handler), releaseNoiseSession(handler)])
			await expect(handler.decodeFrame(frame, node => seen.push(node))).rejects.toThrow('Noise session closed')
			expect(seen).toEqual([ack(1)])
			expect(() => handler.encodeFrame(frame)).toThrow('Noise session closed')
		})

		it('refuses raw frames after release during the handshake', async () => {
			const handler = create()
			const seen: unknown[] = []
			const frame = createFrame(Buffer.from([1]))
			const decoding = handler.decodeFrame(frame, node => seen.push(node))
			await Promise.all([decoding, releaseNoiseSession(handler)])
			await expect(handler.decodeFrame(frame, node => seen.push(node))).rejects.toThrow('Noise session closed')
			await expect(handler.finishInit()).rejects.toThrow('Noise session closed')
			expect(seen).toHaveLength(1)
		})
	})

	describe('NoiseSession WASM release', () => {
		it.each(['wasm', 'node'])('drains both queued chunks before close on %s', async backend => {
			const previous = process.env.BAILEYS_CORE_NOISE_BACKEND
			process.env.BAILEYS_CORE_NOISE_BACKEND = backend
			const freeSpy = jest.spyOn(NoiseSession.prototype, 'free')
			try {
				const handler = makeNoiseHandler({ keyPair: Curve.generateKeyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger })
				await handler.finishInit()
				const server = makeServer()
				const frame = (id: number) => server.send(encodeBinaryNode(ack(id)))
				let released: Promise<void> | undefined
				const received: (BinaryNode | Uint8Array)[] = []
				const onFrame = (value: BinaryNode | Uint8Array) => {
					received.push(value)
					if (received.length === 1) released = releaseNoiseSession(handler)
				}

				await Promise.all([
					handler.decodeFrame(Buffer.concat([frame(1), frame(2)]), onFrame),
					handler.decodeFrame(frame(3), onFrame)
				])
				await released
				expect(received).toEqual([ack(1), ack(2), ack(3)])
				expect(freeSpy).toHaveBeenCalledTimes(1)
			} finally {
				freeSpy.mockRestore()
				if (previous === undefined) delete process.env.BAILEYS_CORE_NOISE_BACKEND
				else process.env.BAILEYS_CORE_NOISE_BACKEND = previous
			}
		})

		it('releases the session even when a queued frame callback throws', async () => {
			const freeSpy = jest.spyOn(NoiseSession.prototype, 'free')
			try {
				const handler = makeNoiseHandler({ keyPair: Curve.generateKeyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger })
				const decoding = handler.decodeFrame(createFrame(Buffer.from('hello')), () => {
					throw new Error('callback failed')
				})
				const released = releaseNoiseSession(handler)
				await expect(decoding).rejects.toThrow('callback failed')
				await released
				expect(freeSpy).toHaveBeenCalledTimes(1)
			} finally {
				freeSpy.mockRestore()
			}
		})

		it('frees NoiseSession once after handover to NodeNoiseTransport and never touches it again', async () => {
			const hasHandover = 'finishInitWithKeys' in NoiseSession.prototype && shouldUseNodeNoiseTransport()
			const freeSpy = jest.spyOn(NoiseSession.prototype, 'free')
			const encryptSpy = jest.spyOn(NoiseSession.prototype, 'encrypt')
			const encodeSpy = jest.spyOn(NoiseSession.prototype, 'encodeFrameRaw')
			try {
				const handler = makeNoiseHandler({
					keyPair: Curve.generateKeyPair(),
					NOISE_HEADER: NOISE_WA_HEADER,
					logger
				})

				await handler.finishInit()
				if (hasHandover) {
					expect(freeSpy).toHaveBeenCalledTimes(1)

					// Transport encryption/framing runs without touching the freed WASM session
					const encBefore = encryptSpy.mock.calls.length
					const frameBefore = encodeSpy.mock.calls.length
					const ct = handler.encrypt(Buffer.from('hello'))
					expect(ct.length).toBeGreaterThan(5)
					const framed = handler.encodeFrame(Buffer.from('world'))
					expect(framed.length).toBeGreaterThan(5)
					expect(encryptSpy).toHaveBeenCalledTimes(encBefore)
					expect(encodeSpy).toHaveBeenCalledTimes(frameBefore)

					expect(() => handler.authenticate(Buffer.from('late'))).not.toThrow()
					expect(() => handler.mixIntoKey(Buffer.alloc(32))).toThrow('NoiseHandshake not initialized')

					// Subsequent/double close is a safe no-op
					await Promise.all([releaseNoiseSession(handler), releaseNoiseSession(handler)])
					expect(freeSpy).toHaveBeenCalledTimes(1)
				} else {
					// The WASM transport owns the session until close.
					expect(freeSpy).toHaveBeenCalledTimes(0)
					expect(handler.encrypt(Buffer.from('hello')).length).toBeGreaterThan(5)
					await Promise.all([releaseNoiseSession(handler), releaseNoiseSession(handler)])
					expect(freeSpy).toHaveBeenCalledTimes(1)
				}
			} finally {
				freeSpy.mockRestore()
				encryptSpy.mockRestore()
				encodeSpy.mockRestore()
			}
		})

		it('frees NoiseSession once on early close before finishInit and is safe on double close', async () => {
			const freeSpy = jest.spyOn(NoiseSession.prototype, 'free')
			try {
				const handler = makeNoiseHandler({
					keyPair: Curve.generateKeyPair(),
					NOISE_HEADER: NOISE_WA_HEADER,
					logger
				})

				await Promise.all([releaseNoiseSession(handler), releaseNoiseSession(handler)])
				expect(freeSpy).toHaveBeenCalledTimes(1)
				expect(() => handler.encrypt(Buffer.from('after-close'))).toThrow('Noise session closed')
			} finally {
				freeSpy.mockRestore()
			}
		})
	})
})
