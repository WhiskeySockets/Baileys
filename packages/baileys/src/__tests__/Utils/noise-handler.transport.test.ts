import { jest } from '@jest/globals'
import { NoiseSession } from 'baileys-core'
import { randomBytes, randomInt } from 'crypto'
import { isDeepStrictEqual } from 'util'
import { NOISE_WA_HEADER } from '../../Defaults'
import { Curve } from '../../Utils/crypto'
import { makeNoiseHandler } from '../../Utils/noise-handler'
import { FrameCodec, NodeNoiseTransport } from '../../Utils/noise-transport'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import {
	ack,
	compressed,
	exchangeFramesAfterHandshake,
	frameBytes,
	logger,
	makeServer,
	message,
	readFramesFromReusedBuffer
} from '../fixtures/noise-server'

const ROUTING_INFO = Buffer.from([8, 2, 8, 18, 8, 13])

/** The published core can't hand over its keys and counts a frame before it refuses it. The tests may run with that one. */
const isPublishedCore = !('finishInitWithKeys' in NoiseSession.prototype)

/** `toEqual` takes seconds for this many bytes, so it only has to show a difference. */
const expectSame = (got: unknown, expected: unknown) => {
	if (!isDeepStrictEqual(got, expected)) {
		expect(got).toEqual(expected)
		throw new Error('not of the same type')
	}
}

/** Cuts `stream` into chunks of random sizes, from single bytes up to `max`. */
const randomChunks = (stream: Buffer, max: number) => {
	const chunks: Buffer[] = []
	for (let at = 0; at < stream.length; ) {
		const end = at + randomInt(1, [4, 200, max][randomInt(3)]!)
		chunks.push(stream.subarray(at, end))
		at = end
	}

	return chunks
}

const previousBackend = process.env.BAILEYS_CORE_NOISE_BACKEND
afterEach(() => {
	if (previousBackend === undefined) {
		delete process.env.BAILEYS_CORE_NOISE_BACKEND
	} else {
		process.env.BAILEYS_CORE_NOISE_BACKEND = previousBackend
	}
})

describe.each(['node', 'wasm'])('Noise transport frames, encrypted by %s', backend => {
	const makeHandler = (routingInfo?: Buffer) => {
		process.env.BAILEYS_CORE_NOISE_BACKEND = backend
		const keyPair = Curve.generateKeyPair()
		const handler = makeNoiseHandler({ keyPair, NOISE_HEADER: NOISE_WA_HEADER, logger, routingInfo })
		// what the handler did before Node encrypted the frames
		const core = new NoiseSession(keyPair.public, NOISE_WA_HEADER, routingInfo)
		return { handler, core, server: makeServer() }
	}

	const makeConnected = async (routingInfo?: Buffer) => {
		const connection = makeHandler(routingInfo)
		await connection.handler.finishInit()
		connection.core.finishInit()
		return connection
	}

	it('uses the backend that was asked for', async () => {
		const encodeFrame = jest.spyOn(NodeNoiseTransport.prototype, 'encodeFrame')
		const { handler } = await makeConnected()
		handler.encodeFrame(Buffer.from('a'))
		expect(encodeFrame).toHaveBeenCalledTimes(backend === 'node' && !isPublishedCore ? 1 : 0)
		encodeFrame.mockRestore()
	})

	it.each([undefined, ROUTING_INFO])('sends the same bytes as the core (routing info: %p)', async routingInfo => {
		const { handler, core, server } = await makeConnected(routingInfo)
		const sizes = [0, 1, 15, 16, 17, 255, 65_519, 65_520, 200_000, ...Array.from({ length: 50 }, () => randomInt(5000))]
		sizes.forEach((size, i) => {
			const payload = randomBytes(size)
			const wire = handler.encodeFrame(payload)
			expect(wire.equals(core.encodeFrameRaw(payload))).toBe(true)
			const start = i ? 0 : NOISE_WA_HEADER.length + (routingInfo ? 7 + routingInfo.length : 0)
			expect(server.read(wire, start).equals(payload)).toBe(true)
		})
	})

	it('puts the header only in front of the first frame when that was sent in the handshake', async () => {
		const { handler, core } = makeHandler()
		for (const text of ['hello', 'finish']) {
			const data = Buffer.from(text)
			expect(handler.encodeFrame(data).equals(core.encodeFrameRaw(data))).toBe(true)
		}

		await handler.finishInit()
		core.finishInit()
		const data = Buffer.from('transport')
		expect(handler.encodeFrame(data).equals(core.encodeFrameRaw(data))).toBe(true)
	})

	it('counts `encrypt` and `encodeFrame` together, as the core does', async () => {
		const { handler, core } = await makeConnected()
		const data = Buffer.from('data')
		expect(Buffer.from(handler.encrypt(data)).equals(core.encrypt(data))).toBe(true)
		expect(handler.encodeFrame(data).equals(core.encodeFrameRaw(data))).toBe(true)
		expect(Buffer.from(handler.encrypt(data)).equals(core.encrypt(data))).toBe(true)
	})

	it('reads random, damaged and split frames exactly as the core does', async () => {
		let damaged = 0
		for (let round = 0; round < 30; round++) {
			const { handler, core, server } = await makeConnected()
			const frames = Array.from({ length: randomInt(1, 40) }, (_, i) => {
				const node = message(i, [0, 20, 700, 5000, 70_000][randomInt(i % 10 ? 4 : 5)]!)
				const frame = server.send(randomInt(3) ? encodeBinaryNode(node) : compressed(node))
				switch (randomInt(12)) {
					case 0: // one bit changed, in the data or in the tag
						damaged++
						frame[randomInt(3, frame.length)]! ^= 1 << randomInt(8)
						return frame
					case 1: // an empty frame, or one that is too short for its tag
						damaged++
						return frameBytes(randomBytes(randomInt(16)))
					default:
						return frame
				}
			})

			for (const chunk of randomChunks(Buffer.concat(frames), 100_000)) {
				const got: unknown[] = []
				await handler.decodeFrame(chunk, node => got.push(node)).catch(error => got.push(error.message))

				const expected: unknown[] = []
				core.feedFrames(chunk)
				try {
					for (let frame = core.nextFrameRaw(); frame; frame = core.nextFrameRaw()) {
						expected.push(await decodeBinaryNode(Buffer.from(frame)))
					}
				} catch (error) {
					expected.push(error instanceof Error ? error.message : error)
				}

				expectSame(got, expected)
			}
		}

		expect(damaged).toBeGreaterThan(0)
		// far more than it needs, for a machine under heavy load
	}, 60_000)

	const itWithNewCore = isPublishedCore ? it.skip : it

	itWithNewCore.each([
		['during the handshake', undefined, false],
		['during the handshake, with routing info', ROUTING_INFO, false],
		['after the handshake', undefined, true],
		['after the handshake, with routing info', ROUTING_INFO, true]
	])(
		'refuses a frame that is too large, and the next one can still be read (%s)',
		async (_, routingInfo, isFinished) => {
			const { handler, core, server } = isFinished ? await makeConnected(routingInfo) : makeHandler(routingInfo)
			expect(() => handler.encodeFrame(Buffer.alloc((1 << 24) - (isFinished ? 16 : 0)))).toThrow(
				'Frame encoding failed: frame is too large (max: 16777216, got: 16777216)'
			)

			const data = Buffer.from('next')
			const wire = handler.encodeFrame(data)
			expect(wire.equals(core.encodeFrameRaw(data))).toBe(true)
			const start = NOISE_WA_HEADER.length + (routingInfo ? 7 + routingInfo.length : 0)
			expect(isFinished ? server.read(wire, start) : wire.subarray(start + 3)).toEqual(data)
		}
	)

	it('reads input of other types as the core does, and loses no number when it refuses one', async () => {
		const transferred = new Uint8Array(4)
		structuredClone(transferred, { transfer: [transferred.buffer] })
		const inputs: any[] = [
			[1, 2, 300],
			new Uint16Array([1, 258]),
			new Int8Array([-1, 5]),
			new DataView(new ArrayBuffer(4)),
			new ArrayBuffer(4),
			new Uint8Array(new SharedArrayBuffer(4)).fill(7),
			'abc',
			'123',
			'é€',
			{},
			transferred,
			new BigInt64Array(1),
			null,
			undefined
		]
		const result = (run: () => Uint8Array) => {
			try {
				return Buffer.from(run()).toString('hex')
			} catch {
				return 'refused'
			}
		}

		const { handler, core } = await makeConnected()
		const results = inputs.flatMap(input => {
			const encrypted = result(() => handler.encrypt(input))
			expect(encrypted).toBe(result(() => core.encrypt(input)))
			const frame = result(() => handler.encodeFrame(input))
			expect(frame).toBe(result(() => core.encodeFrameRaw(input)))
			expect(result(() => handler.decrypt(input))).toBe(result(() => core.decrypt(input)))
			return [encrypted, frame]
		})
		expect(results.filter(text => text === 'refused')).toHaveLength(8)
	})

	it('reads received bytes of other types as the core does', async () => {
		const { handler, server } = makeHandler()
		const received: unknown[] = []
		const onFrame = (node: unknown) => received.push(node)
		const hello = randomBytes(40)
		await handler.decodeFrame(new Uint16Array(frameBytes(hello)) as any, onFrame)
		expect(received.map(frame => Buffer.from(frame as Uint8Array))).toEqual([hello])

		received.length = 0
		await handler.finishInit()
		await handler.decodeFrame([...server.send(encodeBinaryNode(ack(1)))] as any, onFrame)
		await handler.decodeFrame(new Uint16Array(server.send(encodeBinaryNode(ack(2)))) as any, onFrame)
		await expect(handler.decodeFrame(null as any, onFrame)).rejects.toThrow(TypeError)
		await handler.decodeFrame(server.send(encodeBinaryNode(ack(3))), onFrame)
		expect(received).toEqual([ack(1), ack(2), ack(3)])
	})

	it('reads all frames when the caller uses its buffer again too early', async () => {
		process.env.BAILEYS_CORE_NOISE_BACKEND = backend
		await readFramesFromReusedBuffer()
	})

	it('delivers the frames before a damaged one, rejects that one, and still reads the next', async () => {
		const { handler, server } = await makeConnected()
		const [first, bad, next] = [ack(1), ack(2), ack(3)].map(node => server.send(encodeBinaryNode(node)))
		bad![bad!.length - 1]! ^= 0xff

		const received: unknown[] = []
		const onFrame = (node: unknown) => received.push(node)
		await expect(handler.decodeFrame(Buffer.concat([first!, bad!]), onFrame)).rejects.toThrow('Decryption failed')
		expect(received).toEqual([ack(1)])
		await handler.decodeFrame(next!, onFrame)
		expect(received).toEqual([ack(1), ack(3)])
	})

	it('still reads the frames behind a damaged one when the caller has used its buffer again', async () => {
		const { handler, server } = await makeConnected()
		const [bad, second, third] = [ack(1), ack(2), ack(3)].map(node => server.send(encodeBinaryNode(node)))
		bad![10]! ^= 1
		const input = Buffer.concat([bad!, second!, third!.subarray(0, 9)])
		const received: unknown[] = []
		const onFrame = (node: unknown) => received.push(node)
		await expect(handler.decodeFrame(input, onFrame)).rejects.toThrow('Decryption failed')
		input.fill(0)
		await handler.decodeFrame(third!.subarray(9), onFrame)
		expect(received).toEqual([ack(2), ack(3)])
	})

	it('reads a frame that is split at any byte', async () => {
		const { handler, server } = await makeConnected()
		const node = message('split', 60)
		const { length } = frameBytes(Buffer.concat([encodeBinaryNode(node), Buffer.alloc(16)]))
		for (let at = 1; at < length; at++) {
			const wire = server.send(encodeBinaryNode(node))
			const received: unknown[] = []
			await handler.decodeFrame(wire.subarray(0, at), frame => received.push(frame))
			expect(received).toEqual([])
			await handler.decodeFrame(wire.subarray(at), frame => received.push(frame))
			expect(received).toEqual([node])
		}
	})

	it('keeps the order when chunks arrive while a compressed frame is unpacked', async () => {
		const { handler, server } = await makeConnected()
		const nodes = Array.from({ length: 60 }, (_, i) => (i % 5 ? ack(i) : message(i, 20_000)))
		const stream = Buffer.concat(nodes.map((node, i) => server.send(i % 5 ? encodeBinaryNode(node) : compressed(node))))
		const received: unknown[] = []
		await Promise.all(
			randomChunks(stream, 50_000).map(chunk => handler.decodeFrame(chunk, node => received.push(node)))
		)
		expect(received).toEqual(nodes)
	})

	it('hands out handshake frames that do not change when the caller uses its buffer again', async () => {
		const { handler } = makeHandler()
		const [first, second] = [randomBytes(40), randomBytes(40)]
		const input = Buffer.concat([frameBytes(first), frameBytes(second).subarray(0, 20)])
		const received: Uint8Array[] = []
		const onFrame = (frame: Uint8Array | BinaryNode) => received.push(frame as Uint8Array)
		await handler.decodeFrame(input, onFrame)
		input.fill(0)
		await handler.decodeFrame(frameBytes(second).subarray(20), onFrame)
		expect(received.map(frame => Buffer.from(frame))).toEqual([first, second])
		// plain arrays, as from the core: a Buffer has another `slice` and `toString`
		expect(received.map(frame => frame.constructor)).toEqual([Uint8Array, Uint8Array])
	})
})

it.each(['node', 'wasm'])('ends a whole handshake with working keys in both directions (%s)', async backend => {
	process.env.BAILEYS_CORE_NOISE_BACKEND = backend
	await exchangeFramesAfterHandshake()
})

describe('NodeNoiseTransport', () => {
	it('refuses a frame that is too large and can still send the next one', () => {
		const key = randomBytes(32)
		const transport = new NodeNoiseTransport(key, key, Buffer.from('WA'))
		expect(() => transport.encodeFrame(Buffer.alloc((1 << 24) - 16))).toThrow('Frame encoding failed')

		const largest = transport.encodeFrame(Buffer.alloc((1 << 24) - 17, 5))
		expect(largest.subarray(0, 5)).toEqual(Buffer.from([0x57, 0x41, 0xff, 0xff, 0xff]))
		expect(transport.decrypt(largest.subarray(5)).equals(Buffer.alloc((1 << 24) - 17, 5))).toBe(true)
		expect(transport.decrypt(transport.encodeFrame(Buffer.from('next')).subarray(3)).toString()).toBe('next')
	})

	it('never uses a number twice', () => {
		const key = randomBytes(32)
		const transport = new NodeNoiseTransport(key, key)
		Object.assign(transport, { writeCounter: 0xfffffffe, readCounter: 0xfffffffe })
		const last = transport.encrypt(Buffer.from('last'))
		expect(transport.decrypt(last).toString()).toBe('last')
		expect(() => transport.encrypt(Buffer.from('more'))).toThrow('Noise write counter exhausted')
		expect(() => transport.encodeFrame(Buffer.from('more'))).toThrow('Noise write counter exhausted')
		expect(() => transport.decrypt(last)).toThrow('Noise read counter exhausted')
	})
})

describe('FrameCodec', () => {
	it('reads random frames from random chunks, also when more arrive before they are read', () => {
		for (let round = 0; round < 200; round++) {
			const payloads = Array.from({ length: randomInt(1, 40) }, () => randomBytes(randomInt(2) * randomInt(600)))
			const codec = new FrameCodec()
			const frames: Uint8Array[] = []
			const read = (limit: number) => {
				for (let frame; limit > 0 && (frame = codec.nextFrame()); limit--) {
					frames.push(frame)
				}
			}

			for (const chunk of randomChunks(Buffer.concat(payloads.map(frameBytes)), 900)) {
				codec.feed(chunk)
				read(randomInt(2) ? Infinity : randomInt(3))
			}

			read(Infinity)
			// compared at the end: a frame may not change after it was handed out
			expectSame(
				frames.map(frame => Buffer.from(frame)),
				payloads
			)
		}
	})

	it('reads the largest frame and keeps nothing of it', () => {
		const payload = randomBytes(0xffffff)
		const stream = frameBytes(payload)
		const codec = new FrameCodec()
		let frame: Uint8Array | undefined
		for (let at = 0; at < stream.length; at += 65_536) {
			expect(frame).toBeUndefined()
			codec.feed(stream.subarray(at, at + 65_536))
			frame = codec.nextFrame()
		}

		expect(payload.equals(frame!)).toBe(true)
		for (const value of Object.values(codec)) {
			expect(value instanceof Uint8Array ? value.length : 0).toBe(0)
		}
	})

	it('reserves at most 64 KB for a length whose bytes have not arrived', () => {
		const alloc = jest.spyOn(Buffer, 'allocUnsafeSlow')
		const codec = new FrameCodec()
		codec.feed(Buffer.from([0xff, 0xff, 0xff, 1, 2]))
		expect(codec.nextFrame()).toBeUndefined()
		expect(alloc.mock.calls).toEqual([[64 * 1024]])
		alloc.mockRestore()
	})
})
