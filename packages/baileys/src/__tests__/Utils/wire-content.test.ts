import { proto } from 'protococktail'
import { toWireContent } from '../../Utils/wire-content'

const documentMessage = { fileName: 'a.pdf', caption: 'report' }
const voiceNote = { audioMessage: { ptt: true, viewOnce: true } }
const messageContextInfo = { messageSecret: new Uint8Array(32).fill(1) }
const senderKeyDistributionMessage = { groupId: 'g' }
const groupMentions = [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
const wrappedDocument = { documentWithCaptionMessage: { message: { documentMessage } } }
const quoting = (quotedMessage: proto.IMessage) => ({
	extendedTextMessage: { text: 'reply', contextInfo: { stanzaId: 'Q', quotedMessage } }
})

describe('toWireContent', () => {
	it.each<[string, proto.IMessage, proto.IMessage]>([
		[
			'a document with a caption, and leaves the metadata outside',
			{ documentMessage, messageContextInfo, senderKeyDistributionMessage },
			{ ...wrappedDocument, messageContextInfo, senderKeyDistributionMessage }
		],
		[
			'a document that disappears',
			{ ephemeralMessage: { message: { documentMessage } } },
			{ ephemeralMessage: { message: wrappedDocument } }
		],
		[
			'a document that mentions a group',
			{ groupMentionedMessage: { message: { documentMessage } }, messageContextInfo },
			{ groupMentionedMessage: { message: wrappedDocument }, messageContextInfo }
		],
		[
			'a voice note that plays once',
			{ viewOnceMessage: { message: voiceNote }, messageContextInfo },
			{ viewOnceMessageV2Extension: { message: voiceNote }, messageContextInfo }
		],
		[
			'the copy for your other devices',
			{ deviceSentMessage: { destinationJid: 'x', message: { documentMessage } }, messageContextInfo },
			{ deviceSentMessage: { destinationJid: 'x', message: wrappedDocument }, messageContextInfo }
		],
		[
			'the edit of a caption',
			{ protocolMessage: { type: 14, editedMessage: { documentMessage: { caption: 'new' } } } },
			{
				protocolMessage: {
					type: 14,
					editedMessage: { documentWithCaptionMessage: { message: { documentMessage: { caption: 'new' } } } }
				}
			}
		],
		['a quoted document with a caption', quoting({ documentMessage }), quoting(wrappedDocument)],
		[
			'a quoted text that mentions a group',
			quoting({ extendedTextMessage: { text: 'hi', contextInfo: { groupMentions } } }),
			quoting({
				groupMentionedMessage: { message: { extendedTextMessage: { text: 'hi', contextInfo: { groupMentions } } } }
			})
		],
		[
			'a quoted document that mentions a group',
			quoting({ documentMessage: { ...documentMessage, contextInfo: { groupMentions } } }),
			quoting({
				groupMentionedMessage: {
					message: {
						documentWithCaptionMessage: {
							message: { documentMessage: { ...documentMessage, contextInfo: { groupMentions } } }
						}
					}
				}
			})
		]
	])('wraps %s', (_, content, wire) => {
		const before = structuredClone(content)
		const result = toWireContent(content)
		// strict: the plain field must not stay beside its wrapper
		expect(result).toStrictEqual(wire)
		expect(content).toEqual(before)
		expect(toWireContent(result)).toBe(result)

		const decoded = proto.Message.decode(proto.Message.encode(proto.Message.create(content)).finish())
		expect(proto.Message.encode(toWireContent(decoded)).finish()).toEqual(proto.Message.encode(wire).finish())
	})

	it.each<[string, proto.IMessage]>([
		['a text', { conversation: 'hi' }],
		['a reply to a text', quoting({ conversation: 'hi' })],
		['a document without a caption', { documentMessage: { fileName: 'a.pdf' } }],
		['a document that already has its wrapper', wrappedDocument],
		['a photo that opens once', { viewOnceMessage: { message: { imageMessage: { viewOnce: true } } } }],
		['a sound that plays once', { viewOnceMessage: { message: { audioMessage: { viewOnce: true } } } }],
		['a revoke', { protocolMessage: { type: 0, key: { id: 'SENT' } } }],
		['only a group key', { senderKeyDistributionMessage }]
	])('returns %s as it is', (_, content) => {
		expect(toWireContent(content)).toBe(content)
	})
})
