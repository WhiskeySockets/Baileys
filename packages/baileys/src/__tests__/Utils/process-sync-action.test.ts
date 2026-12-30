import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import type { BaileysEventEmitter, Chat, ChatMutation, Contact } from '../../Types'
import { LabelAssociationType } from '../../Types/LabelAssociation'
import { processSyncAction } from '../../Utils/chat-utils'
import type { ILogger } from '../../Utils/logger'

const createMockEventEmitter = () => {
	const emittedEvents: Array<{ event: string; data: unknown }> = []
	const emit = jest.fn((event: string, data: unknown) => {
		emittedEvents.push({ event, data })
		return true
	})
	return {
		emit,
		emittedEvents,
		on: jest.fn(),
		off: jest.fn(),
		removeAllListeners: jest.fn()
	} as unknown as BaileysEventEmitter & { emittedEvents: typeof emittedEvents }
}

const createMockLogger = (): ILogger => ({
	warn: jest.fn(),
	info: jest.fn(),
	debug: jest.fn(),
	error: jest.fn(),
	trace: jest.fn(),
	child: jest.fn(function (this: ILogger) {
		return this
	}),
	level: 'silent'
})

const createSyncAction = (
	action: proto.ISyncActionValue,
	index: string[] = ['type', 'id', 'msgId', '0']
): ChatMutation => ({
	syncAction: { value: action },
	index
})

const mockMe: Contact = { id: 'me@s.whatsapp.net', name: 'Test User' }

describe('processSyncAction', () => {
	let ev: ReturnType<typeof createMockEventEmitter>
	let logger: ILogger

	beforeEach(() => {
		jest.clearAllMocks()
		ev = createMockEventEmitter()
		logger = createMockLogger()
	})

	describe('muteAction', () => {
		it('emits chats.update with muteEndTime when muted', () => {
			const syncAction = createSyncAction({ muteAction: { muted: true, muteEndTimestamp: 1700000000 } }, [
				'mute',
				'chat123@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ id: 'chat123@s.whatsapp.net', muteEndTime: 1700000000 })])
			)
		})

		it('emits null muteEndTime when unmuted', () => {
			const syncAction = createSyncAction({ muteAction: { muted: false, muteEndTimestamp: 0 } }, [
				'mute',
				'chat123@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ muteEndTime: null })])
			)
		})
	})

	describe('archiveChatAction', () => {
		it('emits chats.update with archived true/false', () => {
			const archived = createSyncAction({ archiveChatAction: { archived: true } }, ['archive', 'chat@s.whatsapp.net'])
			processSyncAction(archived, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ archived: true })])
			)
		})

		it('handles type fallback without archiveChatAction', () => {
			const syncAction = createSyncAction({}, ['archive', 'chat@s.whatsapp.net'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ archived: true })])
			)
		})
	})

	describe('markChatAsReadAction', () => {
		it('emits unreadCount 0 when read is true', () => {
			const read = createSyncAction({ markChatAsReadAction: { read: true } }, ['markRead', 'chat@s.whatsapp.net'])
			processSyncAction(read, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ unreadCount: 0 })])
			)
		})

		it('emits unreadCount -1 when read is false', () => {
			const unread = createSyncAction({ markChatAsReadAction: { read: false } }, ['markRead', 'chat@s.whatsapp.net'])
			processSyncAction(unread, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ unreadCount: -1 })])
			)
		})

		it('emits null unreadCount during initial sync when already read', () => {
			const syncAction = createSyncAction({ markChatAsReadAction: { read: true } }, ['markRead', 'chat@s.whatsapp.net'])
			processSyncAction(syncAction, ev, mockMe, { accountSettings: { unarchiveChats: false } }, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ unreadCount: null })])
			)
		})
	})

	describe('deleteMessageForMeAction', () => {
		it('emits messages.delete with correct key', () => {
			const syncAction = createSyncAction({ deleteMessageForMeAction: { deleteMedia: false } }, [
				'deleteMessageForMe',
				'chat@s.whatsapp.net',
				'msg456',
				'1'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('messages.delete', {
				keys: [{ remoteJid: 'chat@s.whatsapp.net', id: 'msg456', fromMe: true }]
			})
		})
	})

	describe('contactAction', () => {
		it('emits contacts.upsert and lid-mapping.update for PN user with LID', () => {
			const syncAction = createSyncAction({ contactAction: { fullName: 'John', lidJid: '123@lid', pnJid: null } }, [
				'contact',
				'5511999@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('contacts.upsert', [
				{
					id: '5511999@s.whatsapp.net',
					name: 'John',
					lid: '123@lid',
					phoneNumber: '5511999@s.whatsapp.net'
				}
			])
			expect(ev.emit).toHaveBeenCalledWith('lid-mapping.update', {
				lid: '123@lid',
				pn: '5511999@s.whatsapp.net'
			})
		})

		it('does not emit events when id is missing', () => {
			const syncAction = createSyncAction({ contactAction: { fullName: 'John', lidJid: '123@lid', pnJid: null } }, [
				'contact',
				''
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emittedEvents.filter(e => e.event === 'contacts.upsert')).toHaveLength(0)
		})
	})

	describe('pushNameSetting', () => {
		it('emits creds.update when name differs', () => {
			const syncAction = createSyncAction({ pushNameSetting: { name: 'New' } }, ['pushName'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('creds.update', { me: { ...mockMe, name: 'New' } })
		})

		it('does not emit when name is same or empty', () => {
			const same = createSyncAction({ pushNameSetting: { name: 'Test User' } }, ['pushName'])
			processSyncAction(same, ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('pinAction', () => {
		it('emits chats.update with pinned timestamp or null', () => {
			const syncAction: ChatMutation = {
				syncAction: { value: { pinAction: { pinned: true }, timestamp: 1700000000 } },
				index: ['pin', 'chat@s.whatsapp.net']
			}
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith(
				'chats.update',
				expect.arrayContaining([expect.objectContaining({ pinned: 1700000000 })])
			)
		})

		it('unarchives a chat that was pinned, and leaves the archive alone when it was unpinned', () => {
			const pin = (pinned: boolean): ChatMutation => ({
				syncAction: { value: { pinAction: { pinned }, timestamp: 1700000000 } },
				index: ['pin_v1', 'chat@s.whatsapp.net']
			})
			processSyncAction(pin(true), ev, mockMe, undefined, logger)
			processSyncAction(pin(false), ev, mockMe, undefined, logger)

			const updates = jest.mocked(ev.emit).mock.calls.map(([, data]) => (data as Partial<Chat>[])[0])
			expect(updates[0]).toEqual({ id: 'chat@s.whatsapp.net', pinned: 1700000000, archived: false })
			expect(updates[1]).toEqual({ id: 'chat@s.whatsapp.net', pinned: null })
		})
	})

	describe('starAction', () => {
		it('emits messages.update with starred value', () => {
			const syncAction = createSyncAction({ starAction: { starred: true } }, [
				'star',
				'chat@s.whatsapp.net',
				'msg',
				'1'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('messages.update', [
				{
					key: { remoteJid: 'chat@s.whatsapp.net', id: 'msg', fromMe: true },
					update: { starred: true }
				}
			])
		})
	})

	describe('clearChatAction', () => {
		const chat = 'chat@s.whatsapp.net'
		const messageRange = { lastMessageTimestamp: 1700000000 }

		it.each([
			['0', true],
			['1', false]
		])('emits chats.clear (deleteStarred %s)', (deleteStarred, keepStarred) => {
			const syncAction = createSyncAction({ clearChatAction: { messageRange } }, [
				'clearChat',
				chat,
				deleteStarred,
				'0'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emittedEvents).toEqual([{ event: 'chats.clear', data: { id: chat, keepStarred, messageRange } }])
		})

		it('ignores a clear without a message range', () => {
			const syncAction = createSyncAction({ clearChatAction: {} }, ['clearChat', chat, '0', '0'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('does NOT emit during initial sync', () => {
			const syncAction = createSyncAction({ clearChatAction: { messageRange } }, ['clearChat', chat, '0', '0'])
			processSyncAction(syncAction, ev, mockMe, { accountSettings: { unarchiveChats: false } }, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('chatLockSettings', () => {
		it('reports the setting without the secret code', () => {
			const secretCode = { transformedData: new Uint8Array([1, 2, 3]) }
			for (const chatLockSettings of [{ hideLockedChats: true, secretCode }, { hideLockedChats: false }, {}]) {
				processSyncAction(createSyncAction({ chatLockSettings }, ['setting_chatLock']), ev, mockMe, undefined, logger)
			}

			expect(ev.emittedEvents).toEqual([
				{ event: 'chats.lock-settings', data: { hideLockedChats: true, hasSecretCode: true } },
				{ event: 'chats.lock-settings', data: { hideLockedChats: false, hasSecretCode: false } }
			])
		})
	})

	describe('quick-replies.update', () => {
		it('keeps one ID through initial sync, replay, rename and deletion', () => {
			const reply = { shortcut: 'schedule', message: 'Weekdays', associatedLabelIds: ['7'] }
			const actions = [reply, reply, { ...reply, shortcut: 'hours' }, { deleted: true }]
			for (const quickReplyAction of actions) {
				processSyncAction(
					createSyncAction({ quickReplyAction }, ['quick_reply', 'q']),
					ev,
					mockMe,
					{ accountSettings: { unarchiveChats: false } },
					logger
				)
			}

			expect(ev.emittedEvents).toEqual(
				actions.map(action => ({
					event: 'quick-replies.update',
					data: { id: 'q', action, deleted: 'deleted' in action }
				}))
			)
			expect(JSON.stringify(jest.mocked(logger.trace).mock.calls)).not.toContain(reply.message)
		})

		it('ignores incomplete replies and retracted actions', () => {
			const action = { quickReplyAction: { deleted: true } }
			processSyncAction(createSyncAction(action, ['quick_reply']), ev, mockMe)
			processSyncAction(createSyncAction({ quickReplyAction: { shortcut: 'hours' } }, ['quick_reply', 'q']), ev, mockMe)
			processSyncAction(
				{ ...createSyncAction(action, ['quick_reply', 'q']), operation: proto.SyncdMutation.SyncdOperation.REMOVE },
				ev,
				mockMe
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	it('accepts ID-only note deletions and ignores malformed upserts', () => {
		for (const noteEditAction of [{ deleted: true }, { chatJid: 'peer@lid' }, { type: 1, chatJid: 'invalid' }]) {
			processSyncAction(createSyncAction({ noteEditAction }, ['note_edit', 'n']), ev, mockMe)
		}

		processSyncAction(createSyncAction({ noteEditAction: { deleted: true } }, ['note_edit']), ev, mockMe)
		expect(ev.emittedEvents).toEqual([{ event: 'chat-notes.update', data: { id: 'n', deleted: true } }])
	})

	describe('labelReorderingAction and labelSublistAction', () => {
		it('emits labels.reorder for non-empty sortedLabelIds and ignores empty lists', () => {
			processSyncAction(
				createSyncAction({ labelReorderingAction: { sortedLabelIds: [3, 1, 2] } }, ['label_reordering']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).toHaveBeenCalledWith('labels.reorder', { sortedLabelIds: [3, 1, 2] })

			jest.clearAllMocks()
			processSyncAction(
				createSyncAction({ labelReorderingAction: { sortedLabelIds: [] } }, ['label_reordering']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('emits labels.sublist on SET and ignores malformed entries', () => {
			processSyncAction(
				createSyncAction({ labelSublistAction: { subListId: 2 } }, ['label_sublist', '5', 'chat@s.whatsapp.net']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).toHaveBeenCalledWith('labels.sublist', {
				type: 'set',
				predefinedId: 5,
				chatId: 'chat@s.whatsapp.net',
				subListId: 2
			})

			jest.clearAllMocks()
			processSyncAction(
				createSyncAction({ labelSublistAction: { subListId: 2 } }, [
					'label_sublist',
					'not-a-num',
					'chat@s.whatsapp.net'
				]),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	it('ignores a label_sublist index with a number instead of a string', () => {
		const index = ['label_sublist', 5, 'chat@s.whatsapp.net'] as unknown as string[]
		expect(() =>
			processSyncAction(
				createSyncAction({ labelSublistAction: { subListId: 2 } }, index),
				ev,
				mockMe,
				undefined,
				logger
			)
		).not.toThrow()
		expect(ev.emit).not.toHaveBeenCalled()
	})

	it('emits labels.sublist remove on label_sublist REMOVE', () => {
		processSyncAction(
			{
				...createSyncAction({}, ['label_sublist', '5', 'chat@s.whatsapp.net']),
				operation: proto.SyncdMutation.SyncdOperation.REMOVE
			},
			ev,
			mockMe,
			undefined,
			logger
		)
		expect(ev.emittedEvents).toEqual([
			{ event: 'labels.sublist', data: { type: 'remove', predefinedId: 5, chatId: 'chat@s.whatsapp.net' } }
		])
	})

	describe('callLogAction', () => {
		it('emits call-log.sync when callLogRecord is present and ignores missing record', () => {
			const record: proto.ICallLogRecord = {
				callId: 'CALL-1',
				callCreatorJid: 'peer@s.whatsapp.net',
				isIncoming: true,
				isVideo: false,
				startTime: 1700000000,
				callResult: proto.CallLogRecord.CallResult.MISSED
			}
			processSyncAction(
				createSyncAction({ callLogAction: { callLogRecord: record } }, [
					'call_log',
					'peer@s.whatsapp.net',
					'CALL-1',
					'1'
				]),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).toHaveBeenCalledWith('call-log.sync', { record })

			jest.clearAllMocks()
			processSyncAction(
				createSyncAction({ callLogAction: {} }, ['call_log', 'peer@s.whatsapp.net', 'CALL-1', '1']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('stickerAction and removeRecentStickerAction', () => {
		it('emits stickers.favorite for valid favorite/unfavorite actions and ignores malformed ones', () => {
			const sticker: proto.SyncActionValue.IStickerAction = {
				isFavorite: true,
				directPath: '/mms/sticker/abc',
				mimetype: 'image/webp',
				width: 512,
				height: 512
			}
			processSyncAction(
				createSyncAction({ stickerAction: sticker }, ['favoriteSticker', 'hash123']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).toHaveBeenCalledWith('stickers.favorite', {
				fileSha256: 'hash123',
				isFavorite: true,
				sticker
			})

			jest.clearAllMocks()
			processSyncAction(
				createSyncAction({ stickerAction: { mimetype: 'image/webp' } }, ['favoriteSticker', 'hash123']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('emits stickers.remove-recent with optional timestamp', () => {
			processSyncAction(
				createSyncAction({ removeRecentStickerAction: { lastStickerSentTs: 1700000000 } }, [
					'removeRecentSticker',
					'hash456'
				]),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).toHaveBeenCalledWith('stickers.remove-recent', {
				fileSha256: 'hash456',
				lastStickerSentTs: 1700000000
			})
		})
	})

	it('reports unstars and untimed removals but ignores retracted sticker changes', () => {
		const sticker = { isFavorite: false }
		const change = createSyncAction({ stickerAction: sticker }, ['favoriteSticker', 'hash'])
		processSyncAction(change, ev, mockMe)
		processSyncAction({ ...change, operation: proto.SyncdMutation.SyncdOperation.REMOVE }, ev, mockMe)
		processSyncAction(createSyncAction({}, ['removeRecentSticker', 'hash']), ev, mockMe)
		expect(ev.emittedEvents).toEqual([
			{ event: 'stickers.favorite', data: { fileSha256: 'hash', isFavorite: false, sticker } },
			{ event: 'stickers.remove-recent', data: { fileSha256: 'hash' } }
		])
	})

	describe('favoritesAction', () => {
		it('emits the whole list in order, also when it is empty', () => {
			for (const favorites of [[{ id: 'a@s.whatsapp.net' }, {}, { id: 'b@lid' }], []]) {
				processSyncAction(
					createSyncAction({ favoritesAction: { favorites } }, ['favorites']),
					ev,
					mockMe,
					undefined,
					logger
				)
			}

			expect(ev.emittedEvents).toEqual([
				{ event: 'favorites.update', data: { ids: ['a@s.whatsapp.net', 'b@lid'] } },
				{ event: 'favorites.update', data: { ids: [] } }
			])
		})
	})

	describe('deleteChatAction', () => {
		it('emits chats.delete when not initial sync', () => {
			const syncAction = createSyncAction({ deleteChatAction: { messageRange: null } }, [
				'deleteChat',
				'chat@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('chats.delete', ['chat@s.whatsapp.net'])
		})

		it('does NOT emit during initial sync', () => {
			const syncAction = createSyncAction({ deleteChatAction: { messageRange: null } }, [
				'deleteChat',
				'chat@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, { accountSettings: { unarchiveChats: false } }, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('labelEditAction', () => {
		it('emits labels.edit', () => {
			const syncAction = createSyncAction(
				{ labelEditAction: { name: 'Important', color: 1, deleted: false, predefinedId: 5 } },
				['label', 'label123']
			)
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('labels.edit', {
				id: 'label123',
				name: 'Important',
				color: 1,
				deleted: false,
				predefinedId: '5'
			})
		})

		it('passes on the list type, state and order, and leaves out what the action does not carry', () => {
			const { ListType } = proto.SyncActionValue.LabelEditAction
			const edit = (action: proto.SyncActionValue.ILabelEditAction) => {
				// through the wire format, where unset fields come back as defaults
				const labelEditAction = proto.SyncActionValue.LabelEditAction.decode(
					proto.SyncActionValue.LabelEditAction.encode(action).finish()
				)
				processSyncAction(createSyncAction({ labelEditAction }, ['label', 'label123']), ev, mockMe, undefined, logger)
			}

			edit({ name: 'VIP', color: 1, type: ListType.CUSTOM, isActive: false, isImmutable: true, orderIndex: 0 })
			expect(ev.emit).toHaveBeenLastCalledWith(
				'labels.edit',
				expect.objectContaining({ type: ListType.CUSTOM, isActive: false, isImmutable: true, orderIndex: 0 })
			)

			edit({ name: 'VIP', color: 1 })
			expect(ev.emit).toHaveBeenLastCalledWith(
				'labels.edit',
				expect.objectContaining({ type: undefined, isActive: undefined, isImmutable: undefined, orderIndex: undefined })
			)
		})
	})

	describe('labelAssociationAction', () => {
		it('emits labels.association for chat label', () => {
			const syncAction = createSyncAction({ labelAssociationAction: { labeled: true } }, [
				LabelAssociationType.Chat,
				'label123',
				'chat@s.whatsapp.net'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('labels.association', {
				type: 'add',
				association: { type: LabelAssociationType.Chat, chatId: 'chat@s.whatsapp.net', labelId: 'label123' }
			})
		})

		it('emits labels.association for message label', () => {
			const syncAction = createSyncAction({ labelAssociationAction: { labeled: true } }, [
				LabelAssociationType.Message,
				'label123',
				'chat@s.whatsapp.net',
				'msg789'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('labels.association', {
				type: 'add',
				association: {
					type: LabelAssociationType.Message,
					chatId: 'chat@s.whatsapp.net',
					messageId: 'msg789',
					labelId: 'label123'
				}
			})
		})
	})

	describe('pnForLidChatAction', () => {
		it('emits lid-mapping.update when pnJid is present', () => {
			const syncAction = createSyncAction({ pnForLidChatAction: { pnJid: '5511999@s.whatsapp.net' } }, [
				'pnForLid',
				'123@lid'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('lid-mapping.update', { lid: '123@lid', pn: '5511999@s.whatsapp.net' })
		})

		it('does not emit when pnJid is missing', () => {
			const syncAction = createSyncAction({ pnForLidChatAction: { pnJid: '' } }, ['pnForLid', '123@lid'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('lockChatAction', () => {
		it('emits chats.lock', () => {
			const syncAction = createSyncAction({ lockChatAction: { locked: true } }, ['lockChat', 'chat@s.whatsapp.net'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('chats.lock', { id: 'chat@s.whatsapp.net', locked: true })
		})
	})

	describe('lidContactAction', () => {
		it('emits contacts.upsert with LID contact', () => {
			const syncAction = createSyncAction({ lidContactAction: { fullName: 'LID Contact' } }, ['lidContact', '123@lid'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('contacts.upsert', [
				{
					id: '123@lid',
					name: 'LID Contact',
					lid: '123@lid',
					phoneNumber: undefined
				}
			])
		})
	})

	describe('settings actions', () => {
		it('localeSetting emits settings.update', () => {
			const syncAction = createSyncAction({ localeSetting: { locale: 'en-US' } }, ['locale'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('settings.update', { setting: 'locale', value: 'en-US' })
		})

		it('unarchiveChatsSetting emits creds.update', () => {
			const syncAction = createSyncAction({ unarchiveChatsSetting: { unarchiveChats: true } }, ['unarchiveChats'])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('creds.update', { accountSettings: { unarchiveChats: true } })
		})
	})

	describe('unprocessable actions', () => {
		it('logs debug for unknown action', () => {
			const syncAction = createSyncAction({ unknownAction: {} } as unknown as proto.ISyncActionValue, [
				'unknown',
				'id123'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(logger.debug).toHaveBeenCalledWith({ operation: undefined }, 'unprocessable update')
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})

	describe('secret-bearing actions', () => {
		const secretBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33, 0x44])
		const secretNeedle = '222,173,190,239'

		const collectLoggedStrings = () => {
			const calls = [
				...(logger.trace as jest.Mock).mock.calls,
				...(logger.debug as jest.Mock).mock.calls,
				...(logger.info as jest.Mock).mock.calls,
				...(logger.warn as jest.Mock).mock.calls,
				...(logger.error as jest.Mock).mock.calls
			]
			return JSON.stringify(calls, (_k, v) => (v instanceof Uint8Array ? Array.from(v).join(',') : v))
		}

		it('never logs or emits sharedDeviceSecretAction secret bytes', () => {
			const syncAction = createSyncAction({ sharedDeviceSecretAction: { secret: secretBytes, ttlMs: 60_000 } }, [
				'shared_device_secret'
			])
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
			expect(collectLoggedStrings()).not.toContain(secretNeedle)
			expect(logger.debug).not.toHaveBeenCalled()
		})

		it('never logs or emits hatchCvmSecretAction or wasaRootSecretAction secrets', () => {
			const cases: Array<[string, proto.ISyncActionValue, string[]]> = [
				['hatchCvmSecretAction', { hatchCvmSecretAction: { secret: secretBytes, generation: 1700000000 } }, ['hatch']],
				[
					'wasaRootSecretAction',
					{ wasaRootSecretAction: { secrets: [{ epoch: 1, rootSecret: secretBytes }] } },
					['wasa_root_secret']
				]
			]
			for (const [, value, index] of cases) {
				jest.clearAllMocks()
				processSyncAction(createSyncAction(value, index), ev, mockMe, undefined, logger)
				expect(ev.emit).not.toHaveBeenCalled()
				expect(collectLoggedStrings()).not.toContain(secretNeedle)
				expect(logger.debug).not.toHaveBeenCalled()
			}
		})

		it('stores NCT salt only in credentials and clears it on a value-less REMOVE', () => {
			const index = ['nct_salt_sync']
			processSyncAction(
				createSyncAction({ nctSaltSyncAction: { salt: secretBytes } }, index),
				ev,
				mockMe,
				undefined,
				logger
			)
			processSyncAction(createSyncAction({ nctSaltSyncAction: {} }, index), ev, mockMe, undefined, logger)
			processSyncAction(
				{ index, syncAction: {}, operation: proto.SyncdMutation.SyncdOperation.REMOVE },
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emittedEvents).toStrictEqual([
				{ event: 'creds.update', data: { nctSalt: Buffer.from(secretBytes) } },
				{ event: 'creds.update', data: { nctSalt: undefined } }
			])
			expect(collectLoggedStrings()).not.toContain(secretNeedle)
		})

		it('redacts chatLockSettings secretCode from logs', () => {
			const syncAction = createSyncAction(
				{
					chatLockSettings: {
						hideLockedChats: true,
						secretCode: {
							encoding: proto.UserPassword.Encoding.UTF8,
							transformer: proto.UserPassword.Transformer.PBKDF2_HMAC_SHA512,
							transformedData: secretBytes,
							transformerArg: [{ key: 'salt', value: { asBlob: secretBytes } }]
						}
					}
				},
				['setting_chatLock']
			)
			processSyncAction(syncAction, ev, mockMe, undefined, logger)
			expect(collectLoggedStrings()).not.toContain(secretNeedle)
		})
	})

	describe('REMOVE operation', () => {
		const remove = (action: proto.ISyncActionValue, index: string[]): ChatMutation => ({
			...createSyncAction(action, index),
			operation: proto.SyncdMutation.SyncdOperation.REMOVE
		})

		it('clears a removed contact instead of upserting it', () => {
			processSyncAction(
				remove({ contactAction: {} }, ['contact', 'chat@s.whatsapp.net']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emittedEvents).toEqual([
				{ event: 'contacts.update', data: [{ id: 'chat@s.whatsapp.net', name: undefined, notify: undefined }] }
			])
		})

		it('clears a removed lid_contact instead of dropping it', () => {
			processSyncAction(remove({ lidContactAction: {} }, ['lid_contact', '123@lid']), ev, mockMe, undefined, logger)
			expect(ev.emittedEvents).toStrictEqual([{ event: 'contacts.update', data: [{ id: '123@lid', name: undefined }] }])
		})

		it('does not reapply a removed pushName setting', () => {
			processSyncAction(
				remove({ pushNameSetting: { name: 'New' } }, ['setting_pushName']),
				ev,
				mockMe,
				undefined,
				logger
			)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('does not reapply an archive REMOVE tombstone', () => {
			processSyncAction(remove({}, ['archive', 'chat@s.whatsapp.net']), ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('does not reapply a deleteChat REMOVE tombstone', () => {
			processSyncAction(remove({}, ['deleteChat', 'chat@s.whatsapp.net', '1']), ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('does not reapply a star REMOVE tombstone', () => {
			processSyncAction(remove({}, ['star', 'chat@s.whatsapp.net', 'msg', '1', '1']), ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it.each([
			[LabelAssociationType.Chat, [LabelAssociationType.Chat, '7', 'chat@s.whatsapp.net']],
			[LabelAssociationType.Message, [LabelAssociationType.Message, '7', 'chat@s.whatsapp.net', 'msg789', '0', '0']]
		])('ignores a %s REMOVE tombstone like WA Web', (_type, index) => {
			processSyncAction(remove({}, index), ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})

		it('still reaches the assignment parser for deviceAgent', () => {
			processSyncAction(remove({}, ['deviceAgent', 'agent1']), ev, mockMe, undefined, logger)
			expect(ev.emit).toHaveBeenCalledWith('agent.update', expect.objectContaining({ id: 'agent1', removed: true }))
		})

		it('still reaches the assignment parser for agentChatAssignment', () => {
			processSyncAction(remove({}, ['agentChatAssignment', 'chat@s.whatsapp.net']), ev, mockMe, undefined, logger)
			expect(ev.emit).not.toHaveBeenCalled()
		})
	})
})
