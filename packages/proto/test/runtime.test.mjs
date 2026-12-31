// What scripts/runtime.js has to get right beyond producing the same results as protobufjs-cli's code,
// which pbjs-parity.test.mjs checks.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import protobufFull from 'protobufjs'
import protobuf from 'protobufjs/minimal.js'
import { proto } from '../index.js'
import { generateIndexJs, HOT_TYPES } from '../scripts/codegen.mjs'

const { BufferWriter, Reader, Writer, util } = protobuf
const hex = bytes => Buffer.from(bytes).toString('hex')
const encode = message => proto.Message.encode(message).finish()
const messageInfo = {
	key: { id: 'A1' },
	message: { extendedTextMessage: { text: 'hi', contextInfo: { quotedMessage: { videoMessage: { url: 'u' } } } } }
}

const file = path => fileURLToPath(new URL(path, import.meta.url))

describe('generated file', () => {
	it('is what the generator writes for the schema in this checkout', () => {
		const directory = mkdtempSync(join(tmpdir(), 'protococktail-'))
		try {
			const output = join(directory, 'index.js')
			generateIndexJs(file('../WAProto.proto'), output)
			const generated = readFileSync(output, 'utf8')
			assert.ok(
				readFileSync(file('../index.js'), 'utf8').startsWith(generated),
				'index.js is out of date: run `pnpm --filter protococktail generate`'
			)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
})

describe('types with a fast path', () => {
	it('have code of their own, and exist in the schema', () => {
		const schema = protobufFull.loadSync(file('../WAProto.proto'))
		const lines = readFileSync(file('../index.js'), 'utf8').split('\n')
		const missing = []
		for (const [path, names] of HOT_TYPES) {
			const type = schema.lookup(`.${path}`)
			if (type?.fullName !== `.${path}`) {
				missing.push(path)
				continue
			}
			const line = lines.find(line => line.includes(`;${path}=$M(`))
			assert.ok(line?.includes('decode(b,p,end,depth)'), `${path} has no fast path`)
			for (const name of names ?? []) if (!type.fields[name]) missing.push(`${path}.${name}`)
		}
		assert.ok(missing.length < HOT_TYPES.size / 2, `most of HOT_TYPES is missing: ${missing.join(', ')}`)
		// A few are not an error: WhatsApp may remove or rename one any day, and only speed is lost then. The daily
		// update has to go through. GitHub shows this line as a warning on the pull request.
		if (missing.length) console.log(`::warning file=packages/proto/scripts/codegen.mjs::HOT_TYPES names what the schema does not have: ${missing.join(', ')}. Remove or rename it there.`)
	})
})

describe('generator', () => {
	// Next to protobufjs, so that the generated file can import it.
	const generate = async (name, body, message = 'Sample', syntax = 'proto3') => {
		const directory = file('../node_modules/.cache')
		mkdirSync(directory, { recursive: true })
		const [schema, output] = [join(directory, `${name}.proto`), join(directory, `${name}.mjs`)]
		writeFileSync(schema, `syntax = "${syntax}";\npackage proto;\nmessage ${message} { ${body} }\n`)
		generateIndexJs(schema, output)
		return (await import(pathToFileURL(output))).proto
	}

	it('resolves forward and recursive references before and after a fallback to the field tables', async () => {
		const { MessageKey } = await generate('references', `
			repeated Child children = 1;
			optional Child.Kind kind = 2;
			message Child {
				enum Kind { FIRST = 0; SECOND = 1; }
				optional MessageKey parent = 1;
			}
		`, 'MessageKey')
		const input = { children: [{ parent: { kind: 'FIRST' } }], kind: 'SECOND' }
		const message = MessageKey.fromObject(input)
		const bytes = MessageKey.encode(message).finish()
		assert.equal(hex(bytes), '0a040a0210001001')
		assert.deepEqual(message.toJSON(), input)

		const decoded = MessageKey.decode(Buffer.concat([bytes, Buffer.from([24, 1])]))
		assert.ok(decoded.children[0] instanceof MessageKey.Child)
		assert.ok(decoded.children[0].parent instanceof MessageKey)
		assert.deepEqual(MessageKey.toObject(decoded, { oneofs: true }), {
			children: [{ parent: { kind: 0, _kind: 'kind' }, _parent: 'parent' }], kind: 1, _kind: 'kind'
		})
		assert.deepEqual(MessageKey.encode(decoded).finish(), bytes)
		assert.deepEqual(decoded.toJSON(), input)
	})

	it('keeps the schema order of lists and maps, which no message of the current schema mixes', async () => {
		const { Sample } = await generate('order', 'repeated int32 a = 3; map<string, int32> b = 2; repeated string c = 1;')
		assert.deepEqual(Object.keys(Sample.create()), ['a', 'b', 'c'])
	})

	const others = Array.from({ length: 101 }, (_, i) => `optional int32 f${i} = ${i + 2};`).join(' ')

	it('converts inherited maps of a type with very many fields, but does not write them', async () => {
		const { Message } = await generate('many-fields-map', `map<string, int32> map = 1; ${others}`, 'Message')
		const inherited = Object.create({ map: { a: 1 }, f0: 1 })
		assert.deepEqual(Message.toObject(inherited), { map: { a: 1 } })
		assert.equal(hex(Message.encode(inherited).finish()), '')
		assert.equal(hex(Message.encode({ map: { a: 1 }, f0: 1 }).finish()), '0a050a016110011001')
	})

	it('writes and converts inherited lists of a type with very many fields', async () => {
		const { Message } = await generate('many-fields', `repeated string list = 1; ${others}`, 'Message')
		assert.equal(hex(Message.encode(Object.create({ list: ['a'], f0: 1 })).finish()), '0a0161')
		assert.equal(hex(Message.encode({ f0: 1, list: ['a'] }).finish()), '0a01611001')
		assert.deepEqual(Message.toObject(Object.create({ list: ['a'], f0: 1 })), { list: ['a'] })
		assert.deepEqual(Message.toObject({ f0: 1, list: ['a'] }), { f0: 1, list: ['a'] })
	})

	it('stops at a schema it has no code for', async () => {
		await assert.rejects(generate('required', 'required int32 a = 1;', 'Sample', 'proto2'), /proto\.Sample\.a: unsupported kind of field: required/)
		await assert.rejects(generate('default', 'optional int32 a = 1 [default = 5];', 'Sample', 'proto2'), /proto\.Sample\.a: unsupported kind of field: explicit default/)
		await assert.rejects(generate('group', 'optional group Group = 1 { optional int32 a = 1; }', 'Sample', 'proto2'), /proto\.Sample\.group: unsupported kind of field: group/)
		await assert.rejects(generate('extension', '} extend Sample { optional int32 a = 100;', 'Sample', 'proto2'), /only messages and enums are supported/)
	})
})

describe('encode() without a writer', () => {
	it('returns a protobufjs writer', () => {
		const writer = proto.Message.encode({ conversation: 'hello' })
		assert.ok(writer instanceof Writer)
		assert.equal(writer.constructor, BufferWriter)
		assert.equal(writer.len, 7)
		assert.equal(hex(writer.finish()), hex(encode({ conversation: 'hello' })))
	})

	it('can be length-delimited, forked and written to', () => {
		const start = () => proto.Message.encode({ conversation: 'x' })
		assert.equal(hex(start().ldelim().finish()), '030a0178')
		assert.equal(hex(proto.Message.encode({}).ldelim().finish()), '00')
		assert.equal(hex(start().uint32(8000).string('y').finish()), '0a0178c03e0179')
		assert.equal(hex(start().fork().uint32(5).ldelim().finish()), '0a01780105')
		assert.equal(hex(start().reset().uint32(5).finish()), '05')
		assert.equal(hex(proto.MessageKey.encode({ id: 'z' }, start()).finish()), '0a01781a017a')
	})

	it('gives a buffer of its own on every finish()', () => {
		const writer = proto.Message.encode({ conversation: 'x' })
		const first = writer.finish()
		const second = writer.finish()
		const third = writer.uint32(5).finish()
		first.fill(0)
		assert.equal(hex(second), '0a0178')
		assert.equal(hex(third), '0a017805')
	})
})

describe('encode() of nested messages', () => {
	it('writes each of them once, whatever the fields around them', () => {
		const around = [{}, { contactMessage: null }, { contactMessage: { displayName: 'a' } }, { conversation: 'a' }, { conversation: null }, { unknown: 1 }]
		for (const fields of around) {
			for (const nestedFirst of [true, false]) {
				let reads = 0
				let message = {
					get conversation() {
						reads++
						return 'x'
					}
				}
				for (let i = 0; i < 16; i++) {
					const nested = { ephemeralMessage: { message } }
					message = nestedFirst ? { ...nested, ...fields } : { ...fields, ...nested }
				}
				encode(message)
				assert.equal(reads, 1, `${JSON.stringify(fields)}, ${nestedFirst ? 'after' : 'before'} the nested message`)
			}
		}
	})
})

describe('the shared scratch buffer', () => {
	it('never shows through in a result', () => {
		const first = encode({ conversation: 'a'.repeat(100) })
		const copy = hex(first)
		const second = encode({ conversation: 'b'.repeat(100) })
		second.fill(0)
		assert.equal(hex(first), copy)
	})

	it('leaves nothing of an earlier message behind base64 without padding', () => {
		encode({ conversation: 'secret'.repeat(1000) })
		const message = { imageMessage: { fileSha256: 'AQI', caption: 'c' }, messageContextInfo: { messageSecret: 'AQIDBA' } }
		assert.equal(hex(encode(message)), '1a071a016322020102' + '9a02061a0401020304')
	})

	it('grows for large messages at every level', () => {
		for (const size of [8180, 8192, 20_000, 3_000_000]) {
			const message = {
				imageMessage: { jpegThumbnail: Buffer.alloc(size, 7), caption: 'é'.repeat(size / 4), url: 'a'.repeat(size), contextInfo: { quotedMessage: { conversation: 'q' } } },
				messageContextInfo: { messageSecret: Buffer.alloc(32, 1) }
			}
			const decoded = proto.Message.decode(encode(message))
			assert.deepEqual(decoded.toJSON(), proto.Message.fromObject(message).toJSON())
		}
	})

	it('survives an encode() inside a getter of the message being encoded', () => {
		let inner
		const imageMessage = {
			url: 'before',
			get caption() {
				inner = encode({ conversation: 'i'.repeat(20_000) })
				assert.throws(() => encode({ conversation: 5 }), TypeError)
				return 'outer'
			}
		}
		const expected = hex(encode({ conversation: 'c', imageMessage: { url: 'before', caption: 'outer' } }))
		assert.equal(hex(encode({ conversation: 'c', imageMessage })), expected)
		assert.equal(proto.Message.decode(inner).conversation.length, 20_000)
	})

	it('is clean again after an exception', () => {
		const expected = hex(encode({ conversation: 'ok' }))
		const bad = {
			conversation: 'x'.repeat(10_000),
			imageMessage: {
				url: 'u',
				get caption() {
					throw new Error('from the getter')
				}
			}
		}
		assert.throws(() => encode(bad), /from the getter/)
		assert.equal(hex(encode({ conversation: 'ok' })), expected)
	})

	it('does not fill up with messages that failed', t => {
		const allocate = t.mock.method(Buffer, 'allocUnsafeSlow')
		for (let i = 0; i < 100; i++) {
			assert.throws(() => encode({ conversation: 'x'.repeat(1000), imageMessage: { url: 5 } }), TypeError)
		}
		assert.equal(allocate.mock.callCount(), 0)
	})
})

describe('several copies of these bindings in one process', () => {
	// They share protobufjs, and with it `roots.default`, where the copy loaded last is found.
	it('each use their own classes', async () => {
		const copies = [await import('../index.js?copy=1'), await import('../index.js?copy=2')]
		for (const { proto } of copies) {
			const bytes = proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(messageInfo)).finish()
			const decoded = proto.WebMessageInfo.decode(bytes)
			assert.ok(decoded.message instanceof proto.Message)
			assert.deepEqual(decoded.toJSON(), messageInfo)
		}
	})

	it('do not depend on what else is registered as `proto`', async () => {
		const expected = hex(proto.WebMessageInfo.encode(messageInfo).finish())
		const copy = await import('../index.js?copy=3')
		const { default: root } = protobuf.roots
		const registered = root.proto
		root.proto = {}
		try {
			assert.equal(hex(copy.proto.WebMessageInfo.encode(messageInfo).finish()), expected)
		} finally {
			root.proto = registered
		}
	})
})

describe('classes', () => {
	it('can be replaced, and work on a frozen namespace', async () => {
		const { proto } = await import('../index.js?copy=4')
		const { Pushname } = proto
		proto.Pushname = 'replaced'
		assert.equal(proto.Pushname, 'replaced')
		proto.Pushname = Pushname
		Object.freeze(proto)
		assert.equal(hex(proto.Pushname.encode({ id: 'a' }).finish()), '0a0161')
	})
})

describe('stored app state keys', () => {
	it('keeps Long parsing for decimal timestamps, large values and malformed strings', () => {
		const { AppStateSyncKeyData } = proto.Message
		for (const timestamp of ['0', '00007', '1783000000000', '999999999999999', '9007199254740993', '-1', '23ms', '12\n']) {
			assert.deepEqual(AppStateSyncKeyData.fromObject({ timestamp }).timestamp, util.Long.fromValue(timestamp, false))
		}
		assert.throws(() => AppStateSyncKeyData.fromObject({ timestamp: '' }), /empty string/)
	})
})

describe('fromObject() with numeric inputs', () => {
	it('preserves the sign and high word of notification and invite timestamps', () => {
		for (const value of [-1, -0, 0, 1.5, 2 ** 31, 2 ** 32 - 1, 2 ** 32, NaN, '4294967296', 1n]) {
			const info = proto.WebMessageInfo.fromObject({ messageTimestamp: value })
			const invite = proto.Message.GroupInviteMessage.fromObject({ inviteExpiration: value })
			assert.deepEqual(info.messageTimestamp, util.Long.fromValue(value, true))
			assert.deepEqual(invite.inviteExpiration, util.Long.fromValue(value, false))
		}
	})

	it('keeps numeric modes, normalizes negative zero and skips unknown names', () => {
		const { StatusPrivacyAction } = proto.SyncActionValue
		const input = Object.create({ mode: -0, userJid: [1, 'a'], shareToFb: 0 })
		input.unknown = true
		const action = StatusPrivacyAction.fromObject(input)
		assert.equal(action.mode, 0)
		assert.equal(action.shareToFb, false)
		assert.deepEqual(action.userJid, ['1', 'a'])
		assert.equal(Object.hasOwn(action, 'unknown'), false)
		assert.equal(StatusPrivacyAction.fromObject({ mode: 999 }).mode, 999)
		assert.equal(StatusPrivacyAction.fromObject({ mode: 'ALLOW_LIST' }).mode, 0)
		assert.equal(Object.hasOwn(StatusPrivacyAction.fromObject({ mode: 'UNKNOWN_MODE' }), 'mode'), false)
	})

	it('leaves falsy lists empty and rejects truthy non-arrays', () => {
		const { StatusPrivacyAction } = proto.SyncActionValue
		for (const userJid of [false, 0, '', null, undefined]) {
			assert.deepEqual(StatusPrivacyAction.fromObject({ userJid }).userJid, [])
		}
		assert.throws(() => StatusPrivacyAction.fromObject({ userJid: 'a' }), /userJid: array expected/)
	})
})

describe('messages given as something else than plain objects', () => {
	it('leaves out what an object only inherits', () => {
		// Instances of older bindings have defaults like '' on their prototype.
		const old = Object.assign(Object.create({ conversation: '', url: '' }), { imageMessage: Object.assign(Object.create({ caption: '' }), { url: 'u' }) })
		assert.equal(hex(encode(old)), '1a030a0175')
		assert.deepEqual(proto.Message.toObject(old), { imageMessage: { url: 'u' } })
	})

	it('never takes over a prototype', () => {
		const message = proto.Message.create(JSON.parse('{"__proto__":{"conversation":"x"}}'))
		assert.equal(Object.getPrototypeOf(message), proto.Message.prototype)
	})

	it('reads the getters of a class in fromObject()', () => {
		class Text {
			get conversation() {
				return 'from a getter'
			}
		}
		assert.deepEqual({ ...proto.Message.fromObject(new Text()) }, { conversation: 'from a getter' })
	})

	it('converts a notification with its stub fields before its key and timestamp', () => {
		const { WebMessageInfo } = proto
		const notification = {
			messageStubType: 27,
			messageStubParameters: ['target'],
			key: { id: 'abc' },
			participant: 'sender',
			messageTimestamp: 1234
		}
		const message = WebMessageInfo.fromObject(notification)
		const bytes = WebMessageInfo.encode(message).finish()
		const decoded = WebMessageInfo.decode(bytes)
		assert.deepEqual(WebMessageInfo.toObject(decoded, { longs: Number }), notification)
		assert.deepEqual(Object.keys(decoded.toJSON()), [
			'key', 'messageTimestamp', 'participant', 'messageStubType', 'messageStubParameters'
		])
		assert.deepEqual(WebMessageInfo.encode(decoded).finish(), bytes)
		assert.notEqual(message.messageStubParameters, notification.messageStubParameters)
	})

	it('sets the fields in schema order in fromObject()', () => {
		// Callers take the type of a message from its first key.
		const message = proto.Message.fromObject({ messageContextInfo: {}, imageMessage: {}, conversation: 'a' })
		assert.deepEqual(Object.keys(message), ['conversation', 'imageMessage', 'messageContextInfo'])
	})
})

describe('decode()', () => {
	it('gives every message its own arrays and empty buffers', () => {
		const decode = () => proto.Message.ImageMessage.decode(Buffer.from('2200', 'hex'))
		const [a, b] = [decode(), decode()]
		assert.notEqual(a.fileSha256, b.fileSha256)
		assert.notEqual(a.interactiveAnnotations, b.interactiveAnnotations)
	})

	it('keeps a map key named __proto__ an ordinary key', () => {
		const { MusicUserIdAction } = proto.SyncActionValue
		const entry = hex(Buffer.from('__proto__'))
		const { musicUserIdMap } = MusicUserIdAction.decode(Buffer.from(`120e0a09${entry}120178`, 'hex'))
		assert.deepEqual(Object.entries(musicUserIdMap), [['__proto__', 'x']])
		assert.equal(Object.getPrototypeOf(musicUserIdMap), Object.prototype)
	})

	it('reads varints that are too long or cut off as protobufjs does', () => {
		// Ten bytes for a 32-bit field as soon as there are more than five.
		const bytes = Buffer.from('08858080808000' + '1002' + '0a0a', 'hex')
		assert.equal(proto.Message.PlaceholderMessage.decode(bytes).type, 5)
		assert.throws(() => proto.Message.PlaceholderMessage.decode(bytes.subarray(0, 9)), RangeError)
		// A 64-bit field at the end keeps the bits that are there, but not in a nested message.
		const { ImageMessage } = proto.Message
		for (const [cut, value] of [['28858080', 5], ['2885808080', 5]]) {
			assert.equal(Number(ImageMessage.decode(Buffer.from(cut, 'hex')).fileLength), value)
		}
		assert.throws(() => proto.Message.decode(Buffer.from('1a0428858080', 'hex')), RangeError)
		assert.throws(() => ImageMessage.decode(Buffer.from('288580', 'hex')), RangeError)
	})

	it('stays inside the message for lengths and strings that point past its end', () => {
		const around = Buffer.from('0a05' + '61e2' + '626262626262', 'hex')
		assert.throws(() => proto.Message.decode(new Uint8Array(around).subarray(0, 4)), RangeError)
		assert.equal(proto.Message.decode(around.subarray(0, 4)).conversation, 'a\ufffd')
		assert.throws(() => proto.Message.decode(Buffer.from('1affffffff0f', 'hex')), RangeError)
	})

	it('reads from a protobufjs reader, for a length of its own, and from an array', () => {
		const { Message } = proto
		const reader = Reader.create(Buffer.from('030a0178' + '0a0179', 'hex'))
		assert.equal(Message.decode(reader, reader.uint32()).conversation, 'x')
		assert.equal(reader.pos, 4)
		assert.equal(Message.decode(reader).conversation, 'y')
		assert.equal(reader.pos, 7)
		assert.equal(Message.decode([10, 1, 120]).conversation, 'x')
		assert.equal(Message.decode(Buffer.from('0a01780a0179', 'hex'), 3).conversation, 'x')
	})

	it('rejects a length outside the input', () => {
		const bytes = Buffer.from('0a0178', 'hex')
		for (const length of [-1, 100, NaN]) assert.throws(() => proto.Message.decode(bytes, length), RangeError)
	})

	it('reads a Buffer where `Uint8Array` is that of another realm, as in a test sandbox', () => {
		const { Uint8Array } = globalThis
		globalThis.Uint8Array = runInNewContext('Uint8Array')
		try {
			assert.equal(proto.Message.decode(Buffer.from('0a0178', 'hex')).conversation, 'x')
		} finally {
			globalThis.Uint8Array = Uint8Array
		}
	})

	it('follows the recursion limits of protobufjs', () => {
		const group = Buffer.from('fb7f' + 'fb7f' + 'fc7f' + 'fc7f', 'hex')
		// One type with generated code of its own and one without.
		const samples = [
			[proto.WebMessageInfo, { key: { id: 'a' } }],
			[proto.DeviceProps, { version: { primary: 1 } }]
		]
		for (const [type, object] of samples) {
			const message = type.fromObject(object)
			const bytes = type.encode(message).finish()
			const calls = [
				() => type.encode(message),
				() => type.decode(bytes),
				() => type.decode(group),
				() => type.fromObject(object),
				() => type.toObject(message)
			]
			for (const call of calls) call()
			const [limit, readerLimit] = [util.recursionLimit, Reader.recursionLimit]
			util.recursionLimit = Reader.recursionLimit = 0
			try {
				for (const call of calls) assert.throws(call, /depth exceeded/)
			} finally {
				util.recursionLimit = limit
				Reader.recursionLimit = readerLimit
			}
		}
	})
})

describe("a caller's own Reader or Writer", () => {
	// `ExtendedTextMessage` has a fast path, `DeviceProps` has none.
	const cases = [
		[proto.Message, { extendedTextMessage: { text: 'secret' } }, message => message.extendedTextMessage.text],
		[proto.DeviceProps, { os: 'secret' }, message => message.os]
	]

	it('decides what decode() returns', () => {
		class Redacting extends protobuf.BufferReader {
			string() {
				super.string()
				return 'redacted'
			}
		}
		for (const [type, message, text] of cases) {
			const bytes = type.encode(message).finish()
			assert.equal(text(type.decode(new Redacting(bytes))), 'redacted')
			const reader = Reader.create(bytes)
			reader.string = () => (Reader.prototype.bytes.call(reader), 'redacted')
			assert.equal(text(type.decode(reader)), 'redacted')
			assert.equal(text(type.decode(Reader.create(bytes))), 'secret')
		}
	})

	it('decides what encode() writes', () => {
		class Redacting extends BufferWriter {
			string() {
				return super.string('redacted')
			}
		}
		for (const [type, message, text] of cases) {
			assert.equal(text(type.decode(type.encode(message, new Redacting()).finish())), 'redacted')
			const writer = Writer.create()
			writer.string = () => BufferWriter.prototype.string.call(writer, 'redacted')
			assert.equal(text(type.decode(type.encode(message, writer).finish())), 'redacted')
			assert.equal(text(type.decode(type.encode(message, Writer.create()).finish())), 'secret')
		}
	})
})

describe('base64', () => {
	// With a fast path and without one. protobufjs-cli's code uses these functions of protobufjs directly.
	const types = [[proto.PreKeySignalMessage, 'message'], [proto.SignalMessage, 'ciphertext']]
	const expected = text => {
		const bytes = util.newBuffer(util.base64.length(text))
		return { bytes, written: util.base64.decode(text, bytes, 0) }
	}
	const outcome = run => {
		try {
			return run()
		} catch (error) {
			return { error: `${error.name}: ${error.message}` }
		}
	}
	const check = text => {
		const want = outcome(() => expected(text))
		for (const [type, field] of types) {
			const got = outcome(() => type.fromObject({ [field]: text })[field])
			if (want.error) {
				assert.equal(got.error, want.error, JSON.stringify(text))
				continue
			}
			assert.equal(got.error, undefined, JSON.stringify(text))
			assert.equal(Object.getPrototypeOf(got), Object.getPrototypeOf(want.bytes))
			assert.equal(got.length, want.bytes.length, JSON.stringify(text))
			// What protobufjs does not write is whatever the memory held before.
			assert.equal(hex(got.subarray(0, want.written)), hex(want.bytes.subarray(0, want.written)), JSON.stringify(text))
			// Neither keeps more memory alive than the other.
			assert.equal(got.buffer.byteLength, want.bytes.buffer.byteLength)
		}
		return !want.error
	}
	let state = 7
	const random = n => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) % 65536 % n
	const randomBytes = length => Uint8Array.from({ length }, () => random(256))

	it('is read as protobufjs reads it, errors included', () => {
		const texts = [
			'', '=', '==', '===', '====', 'A', 'A=', 'A==', 'A===', 'AB', 'AB=', 'AB==', 'AB===', 'ABC', 'ABC=', 'ABC==', 'ABCD', 'ABCD=', 'ABCD====',
			'AB==ABCD', 'ABC=ABCD', 'AB=C', 'A=BC', '=ABC', 'AB=\n', 'ABC\n', 'ABCD\n', '\nABC', 'AB CD', 'ABCD EFG', 'ABCD\r\nEF', ' ABC', 'ABC ', '\tABC',
			'A-_B', 'ABC-', 'ABC_', 'AB-=', 'AB_=', '-_==', 'AB\0D', 'AB.D', 'ABCé', 'ABCŁ', 'ABC\u{1F600}', 'ABCＡ', 'QUJD\u2028', 'AR==', 'ABF=', '/+/+', '++==', '//8='
		]
		assert.ok(texts.filter(check).length > 10)
	})

	it('is read as protobufjs reads it for random texts', () => {
		const strange = [...'=-_ \n\r\t.é\0', '==', 'Ł']
		let accepted = 0
		for (let i = 0; i < 4000; i++) {
			let text = util.base64.encode(randomBytes(40), 0, random(41)).slice(0, random(60))
			for (let n = random(3); n > 0; n--) {
				const at = random(3) ? text.length - random(4) : random(text.length + 1)
				text = text.slice(0, Math.max(at, 0)) + strange[random(strange.length)] + text.slice(Math.max(at, 0) + random(2))
			}
			if (check(text)) accepted++
		}
		assert.ok(accepted > 500 && accepted < 3500, `${accepted} accepted`)
	})

	it('is the same in both directions for every length, and for large data', () => {
		for (const length of [...Array(70).keys(), 3000, 4095, 4096, 4097, 8192, 24573, 200_000]) {
			const around = randomBytes(length + 5), bytes = around.subarray(3, length + 3)
			const text = util.base64.encode(bytes, 0, length)
			check(text)
			for (const value of [bytes, Buffer.from(around.buffer, 3, length), Array.from(bytes), new Uint8ClampedArray(bytes)]) {
				for (const [type, field] of types) {
					assert.equal(type.toObject({ [field]: value, __proto__: type.prototype }, { bytes: String })[field], text)
				}
			}
		}
	})

	it('works without Buffer, as in a browser', () => {
		const [text, bad] = [util.base64.encode(randomBytes(100), 0, 100), 'AB-_']
		const script = `
			delete globalThis.Buffer
			import(${JSON.stringify(new URL('../index.js', import.meta.url).href)}).then(({ proto }) => {
				const message = proto.SignalMessage.fromObject({ ciphertext: ${JSON.stringify(text)} })
				let error
				try { proto.SignalMessage.fromObject({ ciphertext: '${bad}' }) } catch (e) { error = e.message }
				const again = proto.SignalMessage.decode(proto.SignalMessage.encode(message).finish())
				console.log(JSON.stringify([typeof Buffer, message.ciphertext.constructor.name, again.toJSON().ciphertext, error]))
			})`
		const output = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })
		assert.deepEqual(JSON.parse(output), ['undefined', 'Uint8Array', text, 'invalid encoding'])
	})
})

describe('deferred length patches for large nested bodies', () => {
	it('round-trips a large body inside 90 nested levels and cleans up on sibling, re-entry and throw', () => {
		const body = Buffer.alloc(128 * 1024, 0x5a)
		let msg = proto.Message.create({ imageMessage: { jpegThumbnail: body } })
		for (let i = 0; i < 45; i++) msg = proto.Message.create({ viewOnceMessage: { message: msg } })
		const bytes = proto.Message.encode(msg).finish()
		let cur = proto.Message.decode(bytes)
		for (let i = 0; i < 45; i++) cur = cur.viewOnceMessage.message
		assert.deepEqual(Buffer.from(cur.imageMessage.jpegThumbnail), body)

		// Sibling small message after a large patched message inside an outer container
		const conv = proto.Conversation.create({
			id: '123@s.whatsapp.net',
			messages: [
				{ message: { key: { id: 'big' }, message: { imageMessage: { jpegThumbnail: Buffer.alloc(10_000, 1) } } } },
				{ message: { key: { id: 'small' }, message: { conversation: 'hi' } } }
			]
		})
		const decodedConv = proto.Conversation.decode(proto.Conversation.encode(conv).finish())
		assert.equal(decodedConv.messages[0].message.message.imageMessage.jpegThumbnail.length, 10_000)
		assert.equal(decodedConv.messages[1].message.message.conversation, 'hi')

		// Re-entrant encode inside a getter while outer message has deferred patches
		let innerOut
		const outer = {
			id: '123@s.whatsapp.net',
			messages: [
				{ message: { key: { id: 'big' }, message: { imageMessage: { jpegThumbnail: Buffer.alloc(10_000, 2) } } } }
			],
			get name() {
				innerOut = proto.Message.encode({ imageMessage: { jpegThumbnail: Buffer.alloc(5_000, 3) } }).finish()
				return 'ok'
			}
		}
		const outerDec = proto.Conversation.decode(proto.Conversation.encode(outer).finish())
		assert.equal(outerDec.name, 'ok')
		assert.equal(proto.Message.decode(innerOut).imageMessage.jpegThumbnail.length, 5_000)

		// Exception after a deferred patch leaves encoder state clean
		const failing = {
			id: '123@s.whatsapp.net',
			messages: [
				{ message: { key: { id: 'big' }, message: { imageMessage: { jpegThumbnail: Buffer.alloc(10_000, 4) } } } }
			],
			get name() {
				throw new Error('boom')
			}
		}
		assert.throws(() => proto.Conversation.encode(failing), /boom/)
		assert.equal(proto.Message.decode(proto.Message.encode({ conversation: 'after' }).finish()).conversation, 'after')

		// Large UTF-8 string (>= 4096 bytes) inside a quoted message
		const bigText = '日本語🚀hello-'.repeat(600)
		const quotedBigText = proto.Message.create({
			extendedTextMessage: {
				text: 'reply',
				contextInfo: { stanzaId: 'S1', quotedMessage: { conversation: bigText } }
			}
		})
		const decodedBigText = proto.Message.decode(proto.Message.encode(quotedBigText).finish())
		assert.equal(decodedBigText.extendedTextMessage.contextInfo.quotedMessage.conversation, bigText)

		// Re-entrant encode inside a getter immediately after a deferred >=4096-byte field (same _ep)
		let innerSameEp
		const sameEp = {
			jpegThumbnail: Buffer.alloc(8192, 9),
			get caption() {
				innerSameEp = proto.Message.encode({ imageMessage: { jpegThumbnail: Buffer.alloc(4096, 6) } }).finish()
				return 'after'
			}
		}
		const decodedSameEp = proto.Message.ImageMessage.decode(proto.Message.ImageMessage.encode(sameEp).finish())
		assert.equal(decodedSameEp.jpegThumbnail.length, 8192)
		assert.equal(decodedSameEp.jpegThumbnail[0], 9)
		assert.equal(decodedSameEp.caption, 'after')
		assert.equal(proto.Message.decode(innerSameEp).imageMessage.jpegThumbnail[0], 6)
	})

	it('writes a long list of messages with large texts, small ones in between', () => {
		const text = i => (i % 3 ? 'é' : 'a').repeat(i % 5 ? 500 + i : i % 7)
		const messages = Array.from({ length: 400 }, (_, i) => ({
			message: { key: { id: String(i) }, message: { extendedTextMessage: { text: text(i), contextInfo: { stanzaId: 's' } } } }
		}))
		const bytes = proto.HistorySync.encode({ syncType: 0, conversations: [{ id: 'a', messages }, { id: 'b', messages }] }).finish()
		const { conversations } = proto.HistorySync.decode(bytes)
		assert.equal(conversations.length, 2)
		for (const conversation of conversations) {
			conversation.messages.forEach(({ message }, i) => {
				assert.equal(message.key.id, String(i))
				assert.equal(message.message.extendedTextMessage.text, text(i))
				assert.equal(message.message.extendedTextMessage.contextInfo.stanzaId, 's')
			})
		}
	})
})

describe('defaults', () => {
	it('gives every result a 64-bit default of its own', () => {
		const read = () => proto.StatusPSA.toObject(new proto.StatusPSA(), { defaults: true }).campaignId
		const first = read()
		first.low = 5
		assert.equal(read().toString(), '0')
		assert.equal(util.Long.UZERO.toString(), '0')
	})
})

describe('text in a Uint8Array', () => {
	// The reader of protobufjs, which TextDecoder has to agree with.
	const expected = bytes => util.utf8.read(bytes, 0, bytes.length)
	const read = (bytes, make = Uint8Array.from.bind(Uint8Array)) => {
		const { length } = bytes
		const message = [10, ...(length < 128 ? [length] : [(length & 127) | 128, length >> 7]), ...bytes]
		return proto.Message.decode(make(message)).conversation
	}
	const parts = {
		'a byte order mark': [0xef, 0xbb, 0xbf],
		'half a pair': [0xed, 0xa0, 0xbd],
		'an overlong letter': [0xc1, 0x81],
		'a cut letter': [0xe6, 0xbc],
		'a byte that is never valid': [0xff],
		'a real U+FFFD': [0xef, 0xbf, 0xbd],
		'an emoji': [0xf0, 0x9f, 0x98, 0x80],
		'a letter past U+10FFFF': [0xf4, 0x90, 0x80, 0x80]
	}

	for (const [name, part] of Object.entries(parts)) {
		it(`reads ${name} at every place`, () => {
			for (const length of [0, 1, 27, 28, 31, 32, 33, 200]) {
				const text = new Array(length).fill(0x61)
				for (const bytes of [[...part, ...text], [...text, ...part], [...text, ...part, ...text], [0xc3, 0xa9, ...text, ...part]]) {
					assert.equal(read(bytes), expected(Uint8Array.from(bytes)))
				}
			}
		})
	}

	it('reads shared memory', () => {
		const text = [...new TextEncoder().encode('é漢😀'.repeat(10))]
		const shared = bytes => {
			const view = new Uint8Array(new SharedArrayBuffer(bytes.length))
			view.set(bytes)
			return view
		}
		assert.equal(read(text, shared), 'é漢😀'.repeat(10))
		assert.equal(read([...text, 0xff], shared), expected(Uint8Array.from([...text, 0xff])))
	})

	it('reads short non-ASCII, offset views, and long invalid UTF-8 while keeping bytes field types', () => {
		for (const sample of ['Olá! 🚀', 'café', '👍', 'Привет', '日本語']) {
			const raw = proto.Message.encode({
				conversation: sample,
				messageContextInfo: { messageSecret: Buffer.alloc(32, 7) }
			}).finish()
			const padded = new Uint8Array(raw.length + 6)
			padded.fill(0xff)
			padded.set(raw, 3)
			const view = new Uint8Array(padded.buffer, 3, raw.length)
			const fromU8 = proto.Message.decode(view)
			const fromBuf = proto.Message.decode(Buffer.from(raw))
			assert.equal(fromU8.conversation, sample)
			assert.equal(fromBuf.conversation, sample)
			assert.equal(Buffer.isBuffer(fromU8.messageContextInfo.messageSecret), false)
			assert.equal(fromU8.messageContextInfo.messageSecret instanceof Uint8Array, true)
			assert.equal(Buffer.isBuffer(fromBuf.messageContextInfo.messageSecret), true)
		}

		// Multi-chunk invalid UTF-8 (> 4094 code units)
		const longInvalid = new Array(5000)
		for (let i = 0; i < longInvalid.length; i++) longInvalid[i] = i % 11 === 0 ? 0xff : (i % 7 === 0 ? 0xc0 : 0x61 + (i % 26))
		assert.equal(read(longInvalid), expected(Uint8Array.from(longInvalid)))
	})
})

describe('oneofs in toObject()', () => {
	it('names every set field right after it, and only those', () => {
		const message = proto.MessageKey.create({ id: 'a', fromMe: null, participant: undefined, remoteJid: '' })
		const entries = object => Object.entries(proto.MessageKey.toObject(object, { oneofs: true }))
		assert.deepEqual(entries(message), [['remoteJid', ''], ['_remoteJid', 'remoteJid'], ['id', 'a'], ['_id', 'id']])
		assert.deepEqual(entries({ id: 'a', remoteJid: 'b' }), [['remoteJid', 'b'], ['_remoteJid', 'remoteJid'], ['id', 'a'], ['_id', 'id']])
	})
})

describe('large fields around the limit for copying them last', () => {
	it('writes what the writer of protobufjs writes, in lists and nested messages', () => {
		for (const size of [1400, 1530, 1533, 1534, 1535, 1536, 1537, 1540, 1600, 4096, 16380, 16384]) {
			const text = 'a'.repeat(size), bytes = Buffer.alloc(size, 7)
			const image = { jpegThumbnail: bytes, contextInfo: { mentionedJid: [text, 'b', text], quotedMessage: { conversation: text } } }
			const quoted = Writer.create().uint32(10).string(text).finish()
			const context = Writer.create()
			for (const jid of [text, 'b', text]) context.uint32((15 << 3) | 2).string(jid)
			const expected = Writer.create().uint32((3 << 3) | 2).bytes(Writer.create()
				.uint32((16 << 3) | 2).bytes(bytes)
				.uint32((17 << 3) | 2).bytes(Buffer.concat([Writer.create().uint32((3 << 3) | 2).bytes(quoted).finish(), context.finish()]))
				.finish()).finish()
			assert.equal(hex(encode({ imageMessage: image })), hex(expected), String(size))
		}
	})
})
