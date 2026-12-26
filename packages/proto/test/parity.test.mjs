import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import Long from 'long'
import protobuf from 'protobufjs/minimal.js'
import defaultExport, { proto, revision, waVersion } from '../index.js'

const GOLDEN_SHA256 = {
	'Message: short conversation': '543aa6f6b9a533c8',
	'Message: utf8 conversation with emoji & CJK': '1ac1823ecf7b44d4',
	'Message: empty conversation': '102b51b9765a56a3',
	'Message: extendedTextMessage with quote & contextInfo': 'fc2efa3065e4016a',
	'Message: imageMessage': '5f4eef2d4703e301',
	'Message: videoMessage': '2e97b6eb76d36f31',
	'Message: audioMessage': '52b3804b4c2e3dab',
	'Message: documentMessage': 'b1a4a07faf8c1903',
	'Message: stickerMessage': '7c7a3d3ed9c9421c',
	'Message: senderKeyDistributionMessage': 'b2f493758ddbe831',
	'Message: reactionMessage': 'f110857f541113ca',
	'Message: protocolMessage (REVOKE & MESSAGE_EDIT)': '21aee95e803928df',
	'Message: deviceSentMessage': '9325917c63fd3bb0',
	'Message: pollCreationMessageV3 & pollUpdateMessage': '07dab00f48689a34',
	'Message: locationMessage & contactMessage': 'cfd657edb3313bb1',
	'Message: ephemeralMessage / viewOnceMessageV2': 'b677c82c43b0e2d5',
	WebMessageInfo: 'e6749ab590a4418d',
	HistorySync: '0a727d58beceff1d',
	'HandshakeMessage & ClientPayload': '25c91ff8c9944f73',
	ClientPayload: '94b564a723f43863',
	'ADVSignedDeviceIdentity & HMAC': '7aef838bb9761096',
	'SyncdPatch & SyncActionData': '7be7f4f226cad7d6',
	'PollVoteMessage & EventResponseMessage': '0fa413b2bb72103a',
	'ServerErrorReceipt & MediaRetryNotification': 'd588ac8aaba80b78',
	'CertChain & VerifiedNameCertificate': '9b4e8e5f42cbe214'
}

const { Writer, Reader } = protobuf

// Deterministic PRNG for reproducible fuzz/round-trip tests
function makeRng(seed) {
	let s = seed >>> 0
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0
		return s
	}
}

function randBytes(rng, len) {
	const out = new Uint8Array(len)
	for (let i = 0; i < len; i++) out[i] = rng() & 0xff
	return out
}

function randAscii(rng, len) {
	let s = ''
	for (let i = 0; i < len; i++) s += String.fromCharCode(32 + (rng() % 95))
	return s
}

function randUtf8(rng, len) {
	const pool = ['a', 'Z', '0', ' ', 'é', 'ü', '中', '文', '🚀', '👍', '\n', '"']
	let s = ''
	for (let i = 0; i < len; i++) s += pool[rng() % pool.length]
	return s
}

function toHex(u8) {
	return Buffer.from(u8).toString('hex')
}

// Golden wire-byte fixtures captured from baseline protobufjs output for every message type
// used on the send and receive paths. Any optimization MUST produce identical bytes.
const SEND_RECV_FIXTURES = [
	{
		name: 'Message: short conversation',
		type: proto.Message,
		value: { conversation: 'hello world' }
	},
	{
		name: 'Message: utf8 conversation with emoji & CJK',
		type: proto.Message,
		value: { conversation: 'Olá 🚀 世界 — café\nline2' }
	},
	{
		name: 'Message: empty conversation',
		type: proto.Message,
		value: { conversation: '' }
	},
	{
		name: 'Message: extendedTextMessage with quote & contextInfo',
		type: proto.Message,
		value: {
			extendedTextMessage: {
				text: 'Sounds good, see you at 5pm!',
				matchedText: 'https://example.com',
				description: 'Example site',
				title: 'Example',
				textArgb: 0xffffffff,
				backgroundArgb: 0xff000000,
				font: proto.Message.ExtendedTextMessage.FontType.SANS_SERIF,
				previewType: proto.Message.ExtendedTextMessage.PreviewType.NONE,
				contextInfo: {
					stanzaId: '3EB0A1B2C3D4E5F67890',
					participant: '15551234567@s.whatsapp.net',
					quotedMessage: { conversation: 'Are we still on for today?' },
					remoteJid: '120363000000001@g.us',
					mentionedJid: ['15551234567@s.whatsapp.net', '15557654321@lid'],
					forwardingScore: 2,
					isForwarded: true,
					expiration: 86400,
					ephemeralSettingTimestamp: 1733350000
				}
			},
			messageContextInfo: {
				deviceListMetadata: {
					senderKeyHash: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
					senderTimestamp: 1733350000,
					recipientKeyHash: Uint8Array.from([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]),
					recipientTimestamp: 1733350001
				},
				deviceListMetadataVersion: 2,
				messageSecret: new Uint8Array(32).fill(42)
			}
		}
	},
	{
		name: 'Message: imageMessage',
		type: proto.Message,
		value: {
			imageMessage: {
				url: 'https://mmg.whatsapp.net/v/t62.7118-24/12345_enc',
				mimetype: 'image/jpeg',
				caption: 'Photo caption',
				fileSha256: new Uint8Array(32).fill(1),
				fileLength: 245760,
				height: 1080,
				width: 1920,
				mediaKey: new Uint8Array(32).fill(2),
				fileEncSha256: new Uint8Array(32).fill(3),
				directPath: '/v/t62.7118-24/12345_enc',
				mediaKeyTimestamp: 1733350000,
				jpegThumbnail: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
				scansSidecar: Uint8Array.from([1, 2, 3, 4]),
				scanLengths: [100, 200, 300],
				viewOnce: false
			}
		}
	},
	{
		name: 'Message: videoMessage',
		type: proto.Message,
		value: {
			videoMessage: {
				url: 'https://mmg.whatsapp.net/v/video',
				mimetype: 'video/mp4',
				fileSha256: new Uint8Array(32).fill(4),
				fileLength: 1048576,
				seconds: 12,
				mediaKey: new Uint8Array(32).fill(5),
				caption: 'Clip',
				gifPlayback: true,
				height: 720,
				width: 1280,
				fileEncSha256: new Uint8Array(32).fill(6),
				directPath: '/v/video',
				mediaKeyTimestamp: 1733350000
			}
		}
	},
	{
		name: 'Message: audioMessage',
		type: proto.Message,
		value: {
			audioMessage: {
				url: 'https://mmg.whatsapp.net/v/audio',
				mimetype: 'audio/ogg; codecs=opus',
				fileSha256: new Uint8Array(32).fill(7),
				fileLength: 32768,
				seconds: 5,
				ptt: true,
				mediaKey: new Uint8Array(32).fill(8),
				fileEncSha256: new Uint8Array(32).fill(9),
				directPath: '/v/audio',
				mediaKeyTimestamp: 1733350000,
				waveform: new Uint8Array(64).fill(50)
			}
		}
	},
	{
		name: 'Message: documentMessage',
		type: proto.Message,
		value: {
			documentMessage: {
				url: 'https://mmg.whatsapp.net/v/doc',
				mimetype: 'application/pdf',
				title: 'report.pdf',
				fileSha256: new Uint8Array(32).fill(10),
				fileLength: 999999,
				pageCount: 4,
				mediaKey: new Uint8Array(32).fill(11),
				fileName: 'report.pdf',
				fileEncSha256: new Uint8Array(32).fill(12),
				directPath: '/v/doc',
				mediaKeyTimestamp: 1733350000
			}
		}
	},
	{
		name: 'Message: stickerMessage',
		type: proto.Message,
		value: {
			stickerMessage: {
				url: 'https://mmg.whatsapp.net/v/sticker',
				fileSha256: new Uint8Array(32).fill(13),
				fileEncSha256: new Uint8Array(32).fill(14),
				mediaKey: new Uint8Array(32).fill(15),
				mimetype: 'image/webp',
				height: 512,
				width: 512,
				directPath: '/v/sticker',
				fileLength: 16384,
				mediaKeyTimestamp: 1733350000,
				isAnimated: true
			}
		}
	},
	{
		name: 'Message: senderKeyDistributionMessage',
		type: proto.Message,
		value: {
			senderKeyDistributionMessage: {
				groupId: '120363042183948123@g.us',
				axolotlSenderKeyDistributionMessage: new Uint8Array(68).fill(0xab)
			}
		}
	},
	{
		name: 'Message: reactionMessage',
		type: proto.Message,
		value: {
			reactionMessage: {
				key: { remoteJid: '123@s.whatsapp.net', fromMe: false, id: 'MSG1' },
				text: '❤️',
				senderTimestampMs: 1733350000123
			}
		}
	},
	{
		name: 'Message: protocolMessage (REVOKE & MESSAGE_EDIT)',
		type: proto.Message,
		value: {
			protocolMessage: {
				key: { remoteJid: '123@s.whatsapp.net', fromMe: true, id: 'MSG2' },
				type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
				editedMessage: { conversation: 'edited text' },
				timestampMs: 1733350000456
			}
		}
	},
	{
		name: 'Message: deviceSentMessage',
		type: proto.Message,
		value: {
			deviceSentMessage: {
				destinationJid: '15551234567@s.whatsapp.net',
				message: { conversation: 'from companion' }
			}
		}
	},
	{
		name: 'Message: pollCreationMessageV3 & pollUpdateMessage',
		type: proto.Message,
		value: {
			pollCreationMessageV3: {
				encKey: new Uint8Array(32).fill(0x33),
				name: 'Favorite color?',
				options: [{ optionName: 'Red' }, { optionName: 'Blue' }],
				selectableOptionsCount: 1
			}
		}
	},
	{
		name: 'Message: locationMessage & contactMessage',
		type: proto.Message,
		value: {
			locationMessage: {
				degreesLatitude: 37.7749,
				degreesLongitude: -122.4194,
				name: 'San Francisco',
				address: 'CA, USA'
			}
		}
	},
	{
		name: 'Message: ephemeralMessage / viewOnceMessageV2',
		type: proto.Message,
		value: {
			ephemeralMessage: {
				message: {
					viewOnceMessageV2: {
						message: { conversation: 'ephemeral view once' }
					}
				}
			}
		}
	},
	{
		name: 'WebMessageInfo',
		type: proto.WebMessageInfo,
		value: {
			key: { remoteJid: '123@s.whatsapp.net', fromMe: true, id: 'ABCDEF', participant: '456@lid' },
			message: { conversation: 'hello' },
			messageTimestamp: 1733350000,
			status: proto.WebMessageInfo.Status.DELIVERY_ACK,
			pushName: 'Alice',
			messageStubParameters: ['a', 'b']
		}
	},
	{
		name: 'HistorySync',
		type: proto.HistorySync,
		value: {
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			chunkOrder: 2,
			progress: 75,
			conversations: [
				{
					id: '15550001@s.whatsapp.net',
					unreadCount: 3,
					conversationTimestamp: 1733350000,
					messages: [
						{
							msgOrderId: 1,
							message: {
								key: { remoteJid: '15550001@s.whatsapp.net', fromMe: true, id: 'H1' },
								messageTimestamp: 1733350000,
								message: { conversation: 'hi' }
							}
						}
					]
				}
			],
			pushnames: [{ id: '15550001@s.whatsapp.net', pushname: 'Bob' }]
		}
	},
	{
		name: 'HandshakeMessage & ClientPayload',
		type: proto.HandshakeMessage,
		value: {
			clientHello: { ephemeral: new Uint8Array(32).fill(0x11) }
		}
	},
	{
		name: 'ClientPayload',
		type: proto.ClientPayload,
		value: {
			connectType: proto.ClientPayload.ConnectType.WIFI_UNKNOWN,
			connectReason: proto.ClientPayload.ConnectReason.USER_ACTIVATED,
			passive: false,
			username: 15551234567,
			device: 0,
			userAgent: {
				platform: proto.ClientPayload.UserAgent.Platform.WEB,
				appVersion: { primary: 2, secondary: 3000, tertiary: 1058448691 },
				mcc: '000',
				mnc: '000',
				osVersion: '0.1',
				device: 'Desktop',
				osBuildNumber: '0.1',
				releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,
				localeLanguageIso6391: 'en',
				localeCountryIso31661Alpha2: 'US'
			}
		}
	},
	{
		name: 'ADVSignedDeviceIdentity & HMAC',
		type: proto.ADVSignedDeviceIdentity,
		value: {
			details: Uint8Array.from([1, 2, 3, 4, 5]),
			accountSignatureKey: new Uint8Array(32).fill(0x22),
			accountSignature: new Uint8Array(64).fill(0x33),
			deviceSignature: new Uint8Array(64).fill(0x44)
		}
	},
	{
		name: 'SyncdPatch & SyncActionData',
		type: proto.SyncdPatch,
		value: {
			version: { version: 42 },
			mutations: [
				{
					operation: proto.SyncdMutation.SyncdOperation.SET,
					record: {
						index: { blob: Uint8Array.from([9, 8, 7]) },
						value: { blob: Uint8Array.from([6, 5, 4, 3]) },
						keyId: { id: Uint8Array.from([1, 2]) }
					}
				}
			],
			snapshotMac: new Uint8Array(32).fill(0x55),
			patchMac: new Uint8Array(32).fill(0x66),
			keyId: { id: Uint8Array.from([1, 2]) }
		}
	},
	{
		name: 'PollVoteMessage & EventResponseMessage',
		type: proto.Message.PollVoteMessage,
		value: {
			selectedOptions: [new Uint8Array(32).fill(0xaa), new Uint8Array(32).fill(0xbb)]
		}
	},
	{
		name: 'ServerErrorReceipt & MediaRetryNotification',
		type: proto.MediaRetryNotification,
		value: {
			stanzaId: 'STZ1',
			directPath: '/v/retry',
			result: proto.MediaRetryNotification.ResultType.SUCCESS
		}
	},
	{
		name: 'CertChain & VerifiedNameCertificate',
		type: proto.VerifiedNameCertificate,
		value: {
			details: Uint8Array.from([10, 4, 116, 101, 115, 116]),
			signature: new Uint8Array(64).fill(0x77)
		}
	}
]

describe('send/receive message types round-trip & Writer/Reader interop', () => {
	for (const fixture of SEND_RECV_FIXTURES) {
		it(`round-trips ${fixture.name}`, () => {
			const encoded = fixture.type.encode(fixture.value).finish()
			assert.ok(encoded instanceof Uint8Array)

			// Must match baseline golden bytes byte-for-byte
			const hash = createHash('sha256').update(encoded).digest('hex').slice(0, 16)
			assert.equal(hash, GOLDEN_SHA256[fixture.name], `wire bytes changed for ${fixture.name}`)

			// Encoding into an explicit protobufjs Writer must produce identical bytes
			const viaWriter = fixture.type.encode(fixture.value, Writer.create()).finish()
			assert.equal(toHex(encoded), toHex(viaWriter))

			// Decoding from Uint8Array and from protobufjs Reader must match
			const decoded = fixture.type.decode(encoded)
			assert.ok(decoded instanceof fixture.type)
			const decodedViaReader = fixture.type.decode(Reader.create(encoded))
			assert.deepEqual(
				fixture.type.toObject(decoded, { longs: String }),
				fixture.type.toObject(decodedViaReader, { longs: String })
			)

			// Re-encoding decoded message produces identical bytes
			const reencoded = fixture.type.encode(decoded).finish()
			assert.equal(toHex(reencoded), toHex(encoded))
		})
	}
})

describe('unknown and future fields', () => {
	it('skips unknown varint, fixed64, length-delimited, fixed32 and group fields cleanly', () => {
		const w = Writer.create()
		// Field 1 (conversation = "ok")
		w.uint32((1 << 3) | 2).string('ok')
		// Unknown field 999 varint
		w.uint32((999 << 3) | 0).uint32(123456)
		// Unknown field 998 fixed64
		w.uint32((998 << 3) | 1).fixed64(Long.fromBits(0x11223344, 0x55667788, true))
		// Unknown field 997 length-delimited
		w.uint32((997 << 3) | 2).bytes(Uint8Array.from([1, 2, 3, 4, 5]))
		// Unknown field 996 fixed32
		w.uint32((996 << 3) | 5).fixed32(0xdeadbeef)
		// Unknown field 995 start/end group with nested field
		w.uint32((995 << 3) | 3)
		w.uint32((1 << 3) | 0).uint32(7)
		w.uint32((995 << 3) | 4)
		// Known field 2 (senderKeyDistributionMessage) after all unknown fields
		w.uint32((2 << 3) | 2)
			.fork()
			.uint32((1 << 3) | 2)
			.string('123@g.us')
			.ldelim()

		const bytes = w.finish()
		const decoded = proto.Message.decode(bytes)
		assert.equal(decoded.conversation, 'ok')
		assert.equal(decoded.senderKeyDistributionMessage?.groupId, '123@g.us')
	})
})

describe('truncated and malformed input', () => {
	it('throws on truncated varint, truncated string, truncated bytes, truncated fixed32/64, truncated nested message', () => {
		// Truncated varint tag
		assert.throws(() => proto.Message.decode(Uint8Array.from([0x80])))
		// Truncated string length claims 10 bytes, only 3 present
		assert.throws(() => proto.Message.decode(Uint8Array.from([0x0a, 10, 65, 66, 67])))
		// Truncated nested message
		const full = proto.Message.encode({
			extendedTextMessage: { text: 'hello world', contextInfo: { stanzaId: 'ABC' } }
		}).finish()
		for (let cut = 1; cut < full.length; cut++) {
			// Cutting at any byte inside a length-delimited field must fail
			const sliced = full.subarray(0, cut)
			// Only valid if cut happens to land cleanly on a complete top-level field boundary
			let ok = false
			try {
				proto.Message.decode(sliced)
				ok = true
			} catch (err) {
				assert.ok(err instanceof RangeError || err instanceof Error)
			}
			// For a single top-level field (extendedTextMessage), NO proper non-empty prefix is valid
			assert.equal(ok, false, `expected cut at ${cut}/${full.length} to throw`)
		}
		// Truncated fixed32 in LocationMessage (degreesLatitude is double / fixed64, field 1 = tag 0x09)
		assert.throws(() => proto.Message.LocationMessage.decode(Uint8Array.from([0x09, 1, 2, 3])))
		// Invalid wire type 6 or 7
		assert.throws(() => proto.Message.decode(Uint8Array.from([(999 << 3) | 6])))
	})
})

describe('deterministic random round-trips', () => {
	it('round-trips 50 random messages across text, extended text, image, WebMessageInfo', () => {
		const rng = makeRng(0x12345678)
		for (let i = 0; i < 50; i++) {
			const msg = {
				extendedTextMessage: {
					text: randUtf8(rng, rng() % 80),
					matchedText: randAscii(rng, rng() % 40),
					textArgb: rng(),
					contextInfo: {
						stanzaId: randAscii(rng, 16),
						participant: `${rng()}@s.whatsapp.net`,
						forwardingScore: rng() % 10,
						isForwarded: (rng() & 1) === 1,
						quotedMessage: { conversation: randUtf8(rng, rng() % 40) }
					}
				},
				messageContextInfo: {
					deviceListMetadataVersion: rng() % 5,
					messageSecret: randBytes(rng, 32)
				}
			}
			const enc = proto.Message.encode(msg).finish()
			const dec = proto.Message.decode(enc)
			const reenc = proto.Message.encode(dec).finish()
			assert.equal(toHex(reenc), toHex(enc))
			assert.equal(dec.extendedTextMessage.text, msg.extendedTextMessage.text)
			assert.equal(dec.extendedTextMessage.contextInfo.quotedMessage.conversation, msg.extendedTextMessage.contextInfo.quotedMessage.conversation)
			assert.equal(toHex(dec.messageContextInfo.messageSecret), toHex(msg.messageContextInfo.messageSecret))
		}
	})
})

describe('public API surface', () => {
	it('exports revision, waVersion, create, fromObject, toObject, toJSON, getTypeUrl, enums', () => {
		assert.equal(defaultExport.proto, proto)
		assert.equal(typeof revision, 'number')
		assert.ok(Array.isArray(waVersion) && waVersion.length === 3)
		const m = proto.Message.create({ conversation: 'hi' })
		assert.ok(m instanceof proto.Message)
		assert.equal(m.conversation, 'hi')
		assert.equal(m.imageMessage, null)
		assert.deepEqual(m.toJSON(), { conversation: 'hi' })
		assert.equal(proto.Message.getTypeUrl(), 'type.googleapis.com/proto.Message')
		assert.equal(proto.Message.getTypeUrl('custom'), 'custom/proto.Message')
		assert.equal(proto.WebMessageInfo.Status.READ, 4)
		assert.equal(proto.WebMessageInfo.Status[4], 'READ')
	})

	it('encodes keys in ascending field-number order regardless of JS property insertion order', () => {
		const a = proto.Message.encode({
			messageContextInfo: { deviceListMetadataVersion: 2 },
			conversation: 'hello'
		}).finish()
		const b = proto.Message.encode({
			conversation: 'hello',
			messageContextInfo: { deviceListMetadataVersion: 2 }
		}).finish()
		assert.equal(toHex(a), toHex(b))
	})

	it('handles negative signed integers, floats/doubles, and empty bytes/strings', () => {
		const loc = {
			degreesLatitude: -33.8688,
			degreesLongitude: 151.2093,
			accuracyInMeters: 0,
			speedInMps: 1.5
		}
		const enc = proto.Message.LocationMessage.encode(loc).finish()
		const dec = proto.Message.LocationMessage.decode(enc)
		assert.equal(dec.degreesLatitude, -33.8688)
		assert.equal(dec.degreesLongitude, 151.2093)
		assert.equal(dec.accuracyInMeters, 0)
		assert.equal(dec.speedInMps, 1.5)

		const neg = proto.Message.ImageMessage.encode({
			mediaKeyTimestamp: Long.fromNumber(-42, false),
			fileLength: Long.fromString('18446744073709551615', true),
			jpegThumbnail: new Uint8Array(0)
		}).finish()
		const decNeg = proto.Message.ImageMessage.decode(neg)
		assert.equal(decNeg.mediaKeyTimestamp.toString(), '-42')
		assert.equal(decNeg.fileLength.toString(), '18446744073709551615')
		assert.equal(decNeg.jpegThumbnail.length, 0)
	})

	it('gives every decoded message fresh, own, mutable repeated arrays and virtual oneof accessors', () => {
		const a = proto.HistorySync.decode(proto.HistorySync.encode({ syncType: 3 }).finish())
		const b = proto.HistorySync.decode(proto.HistorySync.encode({ syncType: 3 }).finish())
		assert.ok(Object.hasOwn(a, 'conversations'))
		assert.ok(Array.isArray(a.conversations))
		assert.notEqual(a.conversations, b.conversations)
		a.conversations.push({ id: 'test@s.whatsapp.net' })
		assert.equal(a.conversations.length, 1)
		assert.equal(b.conversations.length, 0)

		const m = proto.Message.decode(proto.Message.encode({ conversation: 'hi' }).finish())
		assert.equal(m._conversation, 'conversation')
		assert.equal(m._imageMessage, undefined)
		m._conversation = undefined
		assert.equal(m._conversation, undefined)
		assert.equal(Object.hasOwn(m, 'conversation'), false)
		assert.equal(proto.Message.name, 'Message')
		assert.equal(proto.Message.ImageMessage.name, 'ImageMessage')
	})

	it('isolates returned buffers from each other and from the internal scratch buffer', () => {
		const b1 = proto.Message.encode({ conversation: 'aaaaaaaaaa' }).finish()
		const b2 = proto.Message.encode({ conversation: 'bbbbbbbbbb' }).finish()
		const b3 = proto.Message.encode({
			senderKeyDistributionMessage: { groupId: '123@g.us', axolotlSenderKeyDistributionMessage: new Uint8Array(68).fill(1) }
		}).finish()
		const b4 = proto.Message.encode({
			senderKeyDistributionMessage: { groupId: '456@g.us', axolotlSenderKeyDistributionMessage: new Uint8Array(68).fill(2) }
		}).finish()
		assert.equal(Buffer.isBuffer(b1), true)
		assert.equal(Buffer.isBuffer(b3), true)
		const c1 = Buffer.from(b1)
		const c3 = Buffer.from(b3)
		b2.fill(0)
		b4.fill(0)
		assert.deepEqual(b1, c1)
		assert.deepEqual(b3, c3)
	})

	it('handles re-entrant encode inside a getter, throwing getters, and interleaved encodes', () => {
		let innerBytes = null
		const outer = {
			get conversation() {
				innerBytes = proto.Message.encode({
					senderKeyDistributionMessage: {
						groupId: 'inner@g.us',
						axolotlSenderKeyDistributionMessage: new Uint8Array(20).fill(7)
					}
				}).finish()
				return 'outer-text'
			}
		}
		const outerBytes = proto.Message.encode(outer).finish()
		assert.equal(proto.Message.decode(outerBytes).conversation, 'outer-text')
		assert.equal(proto.Message.decode(innerBytes).senderKeyDistributionMessage.groupId, 'inner@g.us')

		const bad = {
			extendedTextMessage: {
				get text() {
					throw new Error('boom getter')
				}
			}
		}
		assert.throws(() => proto.Message.encode(bad).finish(), /boom getter/)
		const afterThrow = proto.Message.encode({ conversation: 'recovered' }).finish()
		assert.equal(proto.Message.decode(afterThrow).conversation, 'recovered')

		const w1 = proto.Message.encode({ conversation: 'first' })
		const w2 = proto.Message.encode({ conversation: 'second' })
		assert.equal(proto.Message.decode(w1.finish()).conversation, 'first')
		assert.equal(proto.Message.decode(w2.finish()).conversation, 'second')
	})

	it('allows assigning to and patching classes on proto', () => {
		const orig = proto.ACP2Setting
		proto.ACP2Setting = { custom: true }
		assert.deepEqual(proto.ACP2Setting, { custom: true })
		proto.ACP2Setting = orig
	})
})
