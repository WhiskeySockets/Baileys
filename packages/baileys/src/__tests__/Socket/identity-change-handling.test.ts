import NodeCache from '@cacheable/node-cache'
import { jest } from '@jest/globals'
import P from 'pino'
import { handleIdentityChange, type IdentityChangeContext } from '../../Utils/identity-change-handler'
import { type BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })

type ValidateSessionFn = (jid: string) => Promise<{ exists: boolean; reason?: string }>
type AssertSessionsFn = (jids: string[], force?: boolean) => Promise<boolean>

describe('Identity Change Handling', () => {
	let mockValidateSession: jest.Mock<ValidateSessionFn>
	let mockAssertSessions: jest.Mock<AssertSessionsFn>
	let identityAssertDebounce: NodeCache<boolean>
	let mockMeId: string
	let mockMeLid: string | undefined

	function createIdentityChangeNode(from: string, offline?: string): BinaryNode {
		return {
			tag: 'notification',
			attrs: {
				from,
				type: 'encrypt',
				...(offline !== undefined ? { offline } : {})
			},
			content: [
				{
					tag: 'identity',
					attrs: {},
					content: Buffer.from('test-identity-key')
				}
			]
		}
	}

	function createContext(): IdentityChangeContext {
		return {
			meId: mockMeId,
			meLid: mockMeLid,
			validateSession: mockValidateSession,
			assertSessions: mockAssertSessions,
			debounceCache: identityAssertDebounce,
			inFlightRefreshes: new Set<string>(),
			logger
		}
	}

	it('keeps the NodeCache API on the public identity change context', () => {
		const cache: NodeCache<boolean> = createContext().debounceCache
		const parameter: Parameters<typeof handleIdentityChange>[1]['debounceCache'] = cache
		expect(cache.set(mockMeId, true)).toBe(true)
		expect(parameter.del(mockMeId)).toBe(1)
	})

	beforeEach(() => {
		jest.clearAllMocks()
		mockValidateSession = jest.fn()
		mockAssertSessions = jest.fn()
		identityAssertDebounce = new NodeCache<boolean>({ stdTTL: 5, useClones: false })
		mockMeId = 'myuser@s.whatsapp.net'
		mockMeLid = 'mylid@lid'
	})

	describe('Core Checks', () => {
		it('should skip companion devices (device > 0)', async () => {
			const node = createIdentityChangeNode('user:5@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_companion_device')
		})

		it('should process primary device (device 0 or undefined)', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(result.action).toBe('session_refreshed')
		})

		it('should skip self-primary identity (PN match)', async () => {
			const node = createIdentityChangeNode('myuser@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_self_primary')
		})

		it('should skip self-primary identity (LID match)', async () => {
			const node = createIdentityChangeNode('mylid@lid')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_self_primary')
		})

		it('should not treat a contact LID sharing digits with meId as self-primary', async () => {
			mockMeId = '15551234567:1@s.whatsapp.net'
			mockMeLid = '99999999999@lid'
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('15551234567@lid')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).toHaveBeenCalledWith('15551234567@lid')
			expect(mockAssertSessions).toHaveBeenCalledWith(['15551234567@lid'], true)
			expect(result.action).toBe('session_refreshed')
		})

		it('should not treat a contact PN sharing digits with meLid as self-primary', async () => {
			mockMeId = '15551234567:1@s.whatsapp.net'
			mockMeLid = '99999999999:2@lid'
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('99999999999@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).toHaveBeenCalledWith('99999999999@s.whatsapp.net')
			expect(mockAssertSessions).toHaveBeenCalledWith(['99999999999@s.whatsapp.net'], true)
			expect(result.action).toBe('session_refreshed')
		})

		it('should skip self-primary LID even when meId is undefined', async () => {
			const ctx = { ...createContext(), meId: undefined }
			const node = createIdentityChangeNode('mylid@lid')
			const result = await handleIdentityChange(node, ctx)

			expect(mockValidateSession).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_self_primary')
		})

		it('should skip when no existing session', async () => {
			mockValidateSession.mockResolvedValue({ exists: false })

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(mockAssertSessions).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_no_session')
		})

		it('should skip session refresh during offline processing', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })

			const node = createIdentityChangeNode('user@s.whatsapp.net', '0')
			const result = await handleIdentityChange(node, createContext())

			expect(mockAssertSessions).not.toHaveBeenCalled()
			expect(result.action).toBe('skipped_offline')
		})

		it('should refresh session when online with existing session', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(mockAssertSessions).toHaveBeenCalledWith(['user@s.whatsapp.net'], true)
			expect(result.action).toBe('session_refreshed')
		})
	})

	describe('Debounce', () => {
		it('should debounce multiple identity changes for the same JID', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('user@s.whatsapp.net')

			const result1 = await handleIdentityChange(node, createContext())
			expect(result1.action).toBe('session_refreshed')

			const result2 = await handleIdentityChange(node, createContext())
			expect(result2.action).toBe('debounced')
			expect(mockAssertSessions).toHaveBeenCalledTimes(1)
		})

		it('should allow different JIDs to process independently', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const result1 = await handleIdentityChange(createIdentityChangeNode('user1@s.whatsapp.net'), createContext())
			const result2 = await handleIdentityChange(createIdentityChangeNode('user2@s.whatsapp.net'), createContext())

			expect(result1.action).toBe('session_refreshed')
			expect(result2.action).toBe('session_refreshed')
			expect(mockAssertSessions).toHaveBeenCalledTimes(2)
		})
	})

	describe('Error Handling', () => {
		it('should handle assertSessions failure gracefully', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			const testError = new Error('Session assertion failed')
			mockAssertSessions.mockRejectedValue(testError)

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			const result = await handleIdentityChange(node, createContext())

			expect(result.action).toBe('session_refresh_failed')
			expect((result as { error: unknown }).error).toBe(testError)
		})

		it('should propagate validateSession errors', async () => {
			mockValidateSession.mockRejectedValue(new Error('Database error'))

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			await expect(handleIdentityChange(node, createContext())).rejects.toThrow('Database error')
		})
	})

	describe('Edge Cases', () => {
		it('should return invalid_notification when from is missing', async () => {
			const node: BinaryNode = {
				tag: 'notification',
				attrs: { type: 'encrypt' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('key') }]
			}

			const result = await handleIdentityChange(node, createContext())
			expect(result.action).toBe('invalid_notification')
		})

		it('should return no_identity_node when identity child is missing', async () => {
			const node: BinaryNode = {
				tag: 'notification',
				attrs: { from: 'user@s.whatsapp.net', type: 'encrypt' },
				content: []
			}

			const result = await handleIdentityChange(node, createContext())
			expect(result.action).toBe('no_identity_node')
		})

		it('should handle LID JIDs correctly', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			mockAssertSessions.mockResolvedValue(true)

			const node = createIdentityChangeNode('12345@lid')
			const result = await handleIdentityChange(node, createContext())

			expect(mockValidateSession).toHaveBeenCalledWith('12345@lid')
			expect(result.action).toBe('session_refreshed')
		})
	})

	describe('onBeforeSessionRefresh callback', () => {
		it('fires before assertSessions when a session refresh is about to run', async () => {
			mockValidateSession.mockResolvedValue({ exists: true })
			const callOrder: string[] = []
			mockAssertSessions.mockImplementation(async () => {
				callOrder.push('assertSessions')
				return true
			})
			const onBeforeSessionRefresh = jest.fn((jid: string) => {
				callOrder.push(`before:${jid}`)
			})

			const node = createIdentityChangeNode('user@s.whatsapp.net')
			const ctx = { ...createContext(), onBeforeSessionRefresh }
			const result = await handleIdentityChange(node, ctx)

			expect(result.action).toBe('session_refreshed')
			expect(callOrder).toEqual(['before:user@s.whatsapp.net', 'assertSessions'])
		})

		it('does not fire when the refresh is skipped (no session / offline / self)', async () => {
			const onBeforeSessionRefresh = jest.fn()

			// no session
			mockValidateSession.mockResolvedValue({ exists: false })
			await handleIdentityChange(createIdentityChangeNode('a@s.whatsapp.net'), {
				...createContext(),
				onBeforeSessionRefresh
			})
			// offline
			mockValidateSession.mockResolvedValue({ exists: true })
			await handleIdentityChange(createIdentityChangeNode('b@s.whatsapp.net', '0'), {
				...createContext(),
				onBeforeSessionRefresh
			})
			// self-primary
			await handleIdentityChange(createIdentityChangeNode(mockMeId), {
				...createContext(),
				onBeforeSessionRefresh
			})

			expect(onBeforeSessionRefresh).not.toHaveBeenCalled()
		})
	})

	describe('onIdentityChange callback', () => {
		it('fires on online, offline, and no-existing-session primary identity changes', async () => {
			const calls: Array<{ jid: string; lid?: string; offline: boolean }> = []
			const onIdentityChange = jest.fn(async (jid: string, info: { lid?: string; offline: boolean }) => {
				calls.push({ jid, ...info })
			})

			// online with existing session (before validateSession/assertSessions)
			const order: string[] = []
			mockValidateSession.mockImplementation(async () => {
				order.push('validateSession')
				return { exists: true }
			})
			mockAssertSessions.mockImplementation(async () => {
				order.push('assertSessions')
				return true
			})
			const onlineNode: BinaryNode = {
				...createIdentityChangeNode('user1@s.whatsapp.net'),
				attrs: { from: 'user1@s.whatsapp.net', lid: '1001@lid', type: 'encrypt' }
			}
			const r1 = await handleIdentityChange(onlineNode, {
				...createContext(),
				onIdentityChange: async (jid, info) => {
					order.push('onIdentityChange')
					await onIdentityChange(jid, info)
				}
			})
			expect(r1.action).toBe('session_refreshed')
			expect(order).toEqual(['onIdentityChange', 'validateSession', 'assertSessions'])

			// no existing session
			mockValidateSession.mockResolvedValue({ exists: false })
			const r2 = await handleIdentityChange(createIdentityChangeNode('user2@s.whatsapp.net'), {
				...createContext(),
				onIdentityChange
			})
			expect(r2.action).toBe('skipped_no_session')

			// offline notification
			mockValidateSession.mockResolvedValue({ exists: true })
			const r3 = await handleIdentityChange(createIdentityChangeNode('user3@s.whatsapp.net', '0'), {
				...createContext(),
				onIdentityChange
			})
			expect(r3.action).toBe('skipped_offline')

			expect(calls).toEqual([
				{ jid: 'user1@s.whatsapp.net', lid: '1001@lid', offline: false },
				{ jid: 'user2@s.whatsapp.net', lid: undefined, offline: false },
				{ jid: 'user3@s.whatsapp.net', lid: undefined, offline: true }
			])
		})

		it('does not fire for companion devices, self-primary, or debounced duplicates', async () => {
			const onIdentityChange = jest.fn<NonNullable<IdentityChangeContext['onIdentityChange']>>()
			mockValidateSession.mockResolvedValue({ exists: false })

			await handleIdentityChange(createIdentityChangeNode('user:2@s.whatsapp.net'), {
				...createContext(),
				onIdentityChange
			})
			await handleIdentityChange(createIdentityChangeNode(mockMeId), {
				...createContext(),
				onIdentityChange
			})
			await handleIdentityChange(createIdentityChangeNode('dup@s.whatsapp.net'), {
				...createContext(),
				onIdentityChange
			})
			await handleIdentityChange(createIdentityChangeNode('dup@s.whatsapp.net'), {
				...createContext(),
				onIdentityChange
			})

			expect(onIdentityChange).toHaveBeenCalledTimes(1)
			expect(onIdentityChange).toHaveBeenCalledWith('dup@s.whatsapp.net', { lid: undefined, offline: false })
		})
	})
})
