import { dictVersion } from 'protococktail/binary'
import { hkdfInfo } from 'protococktail/media'
import { DICT_VERSION, MEDIA_HKDF_KEY_MAPPING, NOISE_WA_HEADER } from '../../Defaults'
import { decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS, TOKEN_MAP } from '../../WABinary/constants'

describe('WhatsApp Web data from protococktail', () => {
	it('builds the token map from the dictionaries, with the empty list tag at index 0', () => {
		expect(SINGLE_BYTE_TOKENS[0]).toBe('')
		expect(SINGLE_BYTE_TOKENS[1]).toBe('xmlstreamstart')
		expect(TOKEN_MAP['s.whatsapp.net']).toEqual({ index: 3 })
		expect(DOUBLE_BYTE_TOKENS).toHaveLength(4)
		const token = DOUBLE_BYTE_TOKENS[2][17]
		expect(TOKEN_MAP[token]).toEqual({ dict: 2, index: 17 })
	})

	it('round trips a node that uses single and double byte tokens', async () => {
		const node = {
			tag: 'iq',
			attrs: { type: 'get', xmlns: 'w:profile:picture', to: 's.whatsapp.net', [DOUBLE_BYTE_TOKENS[1][5]]: '1' },
			content: [{ tag: 'picture', attrs: { type: 'image' } }]
		}
		expect(await decodeBinaryNode(encodeBinaryNode(node))).toEqual(node)
	})

	it('sends the dictionary version in the connection header', () => {
		expect(DICT_VERSION).toBe(dictVersion)
		expect(NOISE_WA_HEADER[3]).toBe(dictVersion)
	})

	it('Baileys media HKDF info agrees with WhatsApp Web for every type both know', () => {
		const shared = Object.keys(hkdfInfo).filter(type => type in MEDIA_HKDF_KEY_MAPPING)
		expect(shared.length).toBeGreaterThan(5)
		for (const type of shared) {
			const name = MEDIA_HKDF_KEY_MAPPING[type as keyof typeof MEDIA_HKDF_KEY_MAPPING]
			expect(`WhatsApp ${name} Keys`).toBe(hkdfInfo[type])
		}
	})
})
