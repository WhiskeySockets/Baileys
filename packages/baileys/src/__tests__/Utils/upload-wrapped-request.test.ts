import { jest } from '@jest/globals'
import * as http from 'http'
import { Readable, Writable } from 'stream'
import { TLSSocket } from 'tls'

type Answer = (res: unknown) => void
type Callback = (error?: Error | null) => void

let makeRequest: (answer: () => void) => unknown
const request = (_: unknown, onAnswer: Answer) =>
	makeRequest(() => onAnswer(Object.assign(Readable.from(['{}']), { statusCode: 200, headers: {} })))
jest.unstable_mockModule('http', () => ({ ...http, request }))

const { uploadWithNodeHttp } = await import('../../Utils/messages-media')

// what is asked of the connection on Node
const socket = Object.create(TLSSocket.prototype)

/** As in `follow-redirects`: it keeps what is written, to send it again, and passes on the socket of the real request */
class RedirectableRequest extends Writable {
	kept: Uint8Array[] = []
	readonly socket = socket

	constructor(private answer: () => void) {
		super()
	}

	override _write(chunk: Uint8Array, _: string, done: Callback) {
		this.kept.push(chunk)
		done()
	}

	override _final(done: Callback) {
		done()
		this.answer()
	}
}

const members = (answer: () => void) => ({
	socket,
	writableLength: 0,
	on() {},
	destroy() {},
	write: (_: Uint8Array, done: Callback) => done(),
	end: () => setImmediate(answer)
})

describe('a file from memory', () => {
	it.each<[string, typeof makeRequest]>([
		['a stream around the request', answer => new RedirectableRequest(answer)],
		['a plain object', members],
		['an object without a prototype', answer => Object.assign(Object.create(null), members(answer))]
	])('is not given back when it was written to %s, which may still hold it', async (_, make) => {
		makeRequest = make
		const memory = { bytes: Buffer.alloc(200_000), holders: 0 }
		await uploadWithNodeHttp({ url: 'http://127.0.0.1/', filePath: '', memory, headers: {} })
		expect(memory.holders).toBe(1)
	})
})
