import { jest } from '@jest/globals'
import type { SignalRepositoryWithLIDStore } from '../../Types'
import { parseAndInjectE2ESessions } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary/types'

const createUserNode = (jid: string): BinaryNode => ({
	tag: 'user',
	attrs: { jid },
	content: [
		{
			tag: 'skey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
				{ tag: 'value', attrs: {}, content: Buffer.alloc(33) },
				{ tag: 'signature', attrs: {}, content: Buffer.alloc(64) }
			]
		},
		{
			tag: 'key',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 2]) },
				{ tag: 'value', attrs: {}, content: Buffer.alloc(33) }
			]
		},
		{ tag: 'identity', attrs: {}, content: Buffer.alloc(32) },
		{ tag: 'registration', attrs: {}, content: Buffer.alloc(4) }
	]
})

describe('parseAndInjectE2ESessions', () => {
	it('should process all user node', async () => {
		const mockRepository = {
			injectE2ESession: jest.fn<SignalRepositoryWithLIDStore['injectE2ESession']>()
		} as jest.Mocked<Pick<SignalRepositoryWithLIDStore, 'injectE2ESession'>>

		mockRepository.injectE2ESession.mockResolvedValue(undefined)

		const mockNode: BinaryNode = {
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [
						createUserNode('user1@s.whatsapp.net'),
						createUserNode('user2@s.whatsapp.net'),
						createUserNode('user3@s.whatsapp.net')
					]
				}
			]
		}

		await parseAndInjectE2ESessions(mockNode, mockRepository as any)

		expect(mockRepository.injectE2ESession).toHaveBeenCalledTimes(3)
		expect(mockRepository.injectE2ESession).toHaveBeenCalledWith(
			expect.objectContaining({ jid: 'user1@s.whatsapp.net' })
		)
		expect(mockRepository.injectE2ESession).toHaveBeenCalledWith(
			expect.objectContaining({ jid: 'user2@s.whatsapp.net' })
		)
		expect(mockRepository.injectE2ESession).toHaveBeenCalledWith(
			expect.objectContaining({ jid: 'user3@s.whatsapp.net' })
		)
	})

	it('injects the other users before throwing the error of a refused user', async () => {
		const injectE2ESession = jest.fn<SignalRepositoryWithLIDStore['injectE2ESession']>().mockResolvedValue(undefined)
		const refused: BinaryNode = {
			tag: 'user',
			attrs: { jid: 'user2:5@s.whatsapp.net' },
			content: [{ tag: 'error', attrs: { code: '406', text: 'not-acceptable' } }]
		}
		const node: BinaryNode = {
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [createUserNode('user1@s.whatsapp.net'), refused, createUserNode('user3@s.whatsapp.net')]
				}
			]
		}

		await expect(
			parseAndInjectE2ESessions(node, { injectE2ESession } as unknown as SignalRepositoryWithLIDStore)
		).rejects.toThrow('not-acceptable')
		expect(injectE2ESession.mock.calls.map(([{ jid }]) => jid)).toEqual([
			'user1@s.whatsapp.net',
			'user3@s.whatsapp.net'
		])
	})
})
