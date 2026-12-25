import { proto } from 'protococktail'
import { toWireContent } from './wire-content'

/** The encoded bytes of each message object that was already encoded for this send. */
export type EncodedMessages = Map<proto.IMessage, Uint8Array>

/** Field number and wire type of the length-delimited fields that `encodeDeviceSentMessage` writes itself. */
const DEVICE_SENT_MESSAGE_TAG = (31 << 3) | 2
const DEVICE_SENT_MESSAGE_CONTENT_TAG = (2 << 3) | 2
const MESSAGE_CONTEXT_INFO_TAG = (35 << 3) | 2

const hasOnlyKeys = (value: object, first: string, second: string) => {
	for (const key of Object.keys(value)) {
		if (key !== first && key !== second) return false
	}

	return true
}

/**
 * Encodes the copy of a sent message for our own devices around the bytes of the message itself.
 * Returns undefined for a copy with any other field, which a patch hook may have added.
 */
const encodeDeviceSentMessage = (message: proto.IMessage, encoded: EncodedMessages): Uint8Array | undefined => {
	const { deviceSentMessage, messageContextInfo } = message
	const content = deviceSentMessage?.message
	if (
		!content ||
		!hasOnlyKeys(message, 'deviceSentMessage', 'messageContextInfo') ||
		!hasOnlyKeys(deviceSentMessage, 'destinationJid', 'message')
	) {
		return undefined
	}

	// at the depth limit of the wrappers, content can need one more wrapper than inside this copy
	if (toWireContent(content) !== content) return undefined

	const contentBytes = encodeMessageOnce(content, encoded)
	// the generated encoder has no way to take encoded content, so the fields are written here in its order
	const writer = proto.Message.DeviceSentMessage.encode({})
	writer.uint32(DEVICE_SENT_MESSAGE_TAG).fork()
	proto.Message.DeviceSentMessage.encode({ destinationJid: deviceSentMessage.destinationJid }, writer)
	writer.uint32(DEVICE_SENT_MESSAGE_CONTENT_TAG).bytes(contentBytes).ldelim()
	if (messageContextInfo) {
		proto.MessageContextInfo.encode(messageContextInfo, writer.uint32(MESSAGE_CONTEXT_INFO_TAG).fork()).ldelim()
	}

	return writer.finish()
}

/**
 * Encodes a message in the form WhatsApp Web sends, or returns the bytes it was already encoded to. The copy for our own
 * devices contains the message the other side gets, so the two share its bytes.
 *
 * @param message - the message, which must not change while `encoded` is in use
 * @param encoded - the bytes of this send
 * @returns the bytes, without padding
 */
export const encodeMessageOnce = (message: proto.IMessage, encoded: EncodedMessages): Uint8Array => {
	let bytes = encoded.get(message)
	if (!bytes) {
		const content = toWireContent(message)
		bytes = encodeDeviceSentMessage(content, encoded) ?? proto.Message.encode(content).finish()
		encoded.set(message, bytes)
	}

	return bytes
}
