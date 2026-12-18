import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'
import { getBinaryNodeChild } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/messages-recv', () => ({
	makeMessagesRecvSocket: () => ({
		authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		waUploadToServer: async () => ({ mediaUrl: '', directPath: '' })
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeBusinessSocket } = await import('../../Socket/business')

describe('updateBusinessProfile', () => {
	const sock = makeBusinessSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })

	beforeEach(() => query.mockReset())

	it('is the same function as updateBussinesProfile', () => {
		expect(sock.updateBusinessProfile).toBe(sock.updateBussinesProfile)
	})

	it('sends the same business_profile delta as the old name', async () => {
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })

		await sock.updateBusinessProfile({ description: 'Open late', websites: ['https://example.test'] })
		await sock.updateBussinesProfile({ description: 'Open late', websites: ['https://example.test'] })

		expect(query).toHaveBeenCalledTimes(2)
		expect(query.mock.calls[0]![0]).toEqual(query.mock.calls[1]![0])

		const iq = query.mock.calls[0]![0]
		expect(iq.attrs).toMatchObject({ type: 'set', xmlns: 'w:biz' })
		const profile = getBinaryNodeChild(iq, 'business_profile')!
		expect(profile.attrs).toEqual({ v: '3', mutation_type: 'delta' })
		expect(profile.content).toEqual([
			{ tag: 'description', attrs: {}, content: 'Open late' },
			{ tag: 'website', attrs: {}, content: 'https://example.test' }
		])
	})
})
