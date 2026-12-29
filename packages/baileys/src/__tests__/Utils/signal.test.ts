import { jest } from '@jest/globals'
import { SignalError } from 'libsignal'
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

	it.each([
		['goes on after keys that cannot be used', new SignalError('INVALID_BUNDLE', 'bad signature'), 6, ['user1']],
		['stops after the devices of one turn when a session cannot be saved', new Error('disk full'), 4, []]
	])('%s', async (_, error, calls, withoutKeys) => {
		// so that no other test has used some of the turns
		await new Promise(resolve => setImmediate(resolve))
		const injectE2ESession = jest
			.fn<SignalRepositoryWithLIDStore['injectE2ESession']>()
			.mockResolvedValue(undefined)
			.mockRejectedValueOnce(error)
		const users = Array.from({ length: 6 }, (_, i) => `user${i + 1}@s.whatsapp.net`)
		const node: BinaryNode = {
			tag: 'iq',
			attrs: {},
			content: [{ tag: 'list', attrs: {}, content: users.map(createUserNode) }]
		}
		const open = new Set(users)

		await expect(
			parseAndInjectE2ESessions(node, { injectE2ESession } as unknown as SignalRepositoryWithLIDStore, true, open)
		).rejects.toBe(error)
		expect(injectE2ESession).toHaveBeenCalledTimes(calls)
		expect([...open]).toEqual(withoutKeys.map(user => `${user}@s.whatsapp.net`))
	})

	it('throws the error of the store when a session cannot be saved after a refused user', async () => {
		const error = new Error('disk full')
		const injectE2ESession = jest.fn<SignalRepositoryWithLIDStore['injectE2ESession']>().mockRejectedValue(error)
		const refused: BinaryNode = {
			tag: 'user',
			attrs: { jid: 'user1:5@s.whatsapp.net' },
			content: [{ tag: 'error', attrs: { code: '406', text: 'not-acceptable' } }]
		}
		const node: BinaryNode = {
			tag: 'iq',
			attrs: {},
			content: [{ tag: 'list', attrs: {}, content: [refused, createUserNode('user2@s.whatsapp.net')] }]
		}

		await expect(
			parseAndInjectE2ESessions(node, { injectE2ESession } as unknown as SignalRepositoryWithLIDStore)
		).rejects.toBe(error)
	})
})
