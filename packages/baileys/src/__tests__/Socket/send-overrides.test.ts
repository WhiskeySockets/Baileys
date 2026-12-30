import type { proto } from 'protococktail'
import { composePatches } from '../../Socket/send-overrides'
import { buildInteractiveContent, patchInteractiveMessageForDevice } from '../../Utils/interactive-messages'

describe('composePatches', () => {
	const phone = '12345@s.whatsapp.net'

	it.each(['message', 'copy for our own devices'])('keeps the chosen copy button format of a %s', async kind => {
		const content = await buildInteractiveContent(
			{
				body: 'Code',
				nativeFlow: {
					copyButtonFormat: 'interactive',
					buttons: [{ name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy', copy_code: 'A1' }) }]
				}
			},
			async () => ({})
		)
		const message: proto.IMessage =
			kind === 'message' ? content : { deviceSentMessage: { destinationJid: phone, message: content } }
		const patched = (await composePatches(
			msg => msg,
			msg => msg
		)(message, [phone])) as proto.IMessage
		expect(patched).not.toBe(message)
		expect(patchInteractiveMessageForDevice(patched, phone)).toBe(patched)
	})
})
