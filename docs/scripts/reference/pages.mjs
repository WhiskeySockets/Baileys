// What each page of the generated references shows, in reading order.
//
// A page lists its symbols by name (`names`) or takes a whole source file (`files`).
// `methods` names the type whose members are methods of the socket. Anything that no page
// mentions goes to the internals page that owns its file, or to the page marked `rest`.
// So a new export never gets between the things people use: move it up here by hand
// when it is meant for them.
//
// `first` puts the most used methods or events on top. `fields` does the same for the fields of a
// type, and says which are required when the type itself does not. `covers` are types that a
// page explains as a whole.
//
// `guides` are the pages of the documentation to read first.

const baileys = [
  {
    group: 'Start here',
    pages: [
      {
        slug: 'make-wa-socket',
        title: 'makeWASocket',
        description: 'Create a socket, and what you get back.',
        guides: ['/quickstart', '/concepts/connection'],
        names: ['makeWASocket', 'UserFacingSocketConfig', 'WASocket', 'DEFAULT_CONNECTION_CONFIG']
      },
      {
        slug: 'socket-options',
        title: 'Socket options',
        description: 'Every option of makeWASocket(), with its default.',
        guides: ['/concepts/socket-config'],
        fields: {
          SocketConfig: {
            required: ['auth'],
            first: [
              'auth', 'browser', 'logger', 'cachedGroupMetadata', 'getMessage', 'markOnlineOnConnect', 'syncFullHistory',
              'shouldSyncHistoryMessage', 'autoConnect', 'reconnect', 'shouldIgnoreJid', 'agent', 'fetchAgent', 'version', 'countryCode'
            ]
          }
        },
        names: [
          'SocketConfig', 'defaultReconnectPolicy', 'ReconnectPolicy', 'ReconnectContext', 'Browsers', 'BrowsersMap',
          'WABrowserDescription', 'WAVersion', 'fetchLatestWaWebVersion', 'fetchLatestBaileysVersion', 'CacheStore',
          'PossiblyExtendedCacheStore', 'RecentMessageCacheOptions', 'TransactionCapabilityOptions', 'HttpRequestOptions',
          'PatchedMessageWithRecipientJID', 'NoiseCertificateRoot'
        ]
      },
      {
        slug: 'events',
        title: 'Events',
        description: 'Every event of sock.ev, and what its listeners receive.',
        guides: ['/concepts/events', '/concepts/event-reference'],
        events: 'BaileysEventMap',
        covers: ['BaileysEventMap', 'BusinessEventMap', 'AssignmentEventMap'],
        first: [
          'messages.upsert', 'connection.update', 'creds.update', 'messages.update', 'messages.reaction', 'messages.delete',
          'message-receipt.update', 'messages.media-update', 'groups.upsert', 'groups.update', 'group-participants.update',
          'group.join-request', 'chats.upsert', 'chats.update', 'chats.delete', 'contacts.upsert', 'contacts.update', 'presence.update',
          'call', 'messaging-history.set', 'messaging-history.status', 'messaging-history.error', 'lid-mapping.update', 'blocklist.set',
          'blocklist.update', 'newsletter.reaction', 'newsletter.view', 'labels.edit', 'labels.association', 'community.groups.update'
        ],
        names: ['SocketEventEmitter', 'BaileysEventEmitter', 'BaileysEvent']
      },
      {
        slug: 'auth-state',
        title: 'Auth state',
        description: 'Keep the login: the built-in stores, and the types for your own.',
        guides: ['/authentication/session-management', '/authentication/sql-auth-store', '/authentication/custom-auth-store'],
        names: [
          'useSqliteAuthState', 'useMultiFileAuthState', 'migrateAuthState', 'makeCacheableSignalKeyStore', 'initAuthCreds',
          'openSqliteAuthStore', 'openPostgresAuthStore', 'BufferJSON', 'AuthFileCorruptError', 'AuthenticationState', 'AuthenticationCreds',
          'SignalKeyStore', 'SignalDataTypeMap', 'SignalDataSet', 'SignalDataType', 'SignalKeyStoreWithTransaction',
          'SignalKeyStoreWithRecordTransaction', 'TransactionScope', 'RecordRef', 'SignalAuthState', 'SignalCreds',
          'MigrateAuthStateOptions', 'MigrateAuthStateResult', 'SqliteAuthStateDriver', 'SqliteAuthStoreOptions', 'PostgresAuthStoreOptions',
          'AuthStore', 'AuthStoreAccount', 'AuthStoreState', 'PostgresPool', 'PostgresClient', 'AccountSettings',
          'KeyPair', 'SignedKeyPair', 'CurveKeyPair', 'ProtocolAddress', 'SignalIdentity', 'LTHashState', 'MessageSecretRecord'
        ]
      }
    ]
  },
  {
    group: 'Socket methods',
    pages: [
      {
        slug: 'messages',
        title: 'Message methods',
        sidebarTitle: 'Messages',
        description: 'Send, download, read and star messages, and ask for older ones.',
        guides: ['/messaging/sending-messages', '/messaging/receipts', '/messaging/downloading-media', '/concepts/history-sync'],
        methods: 'WASocketMessages',
        first: ['sendMessage', 'readMessages', 'downloadMediaMessage', 'updateMediaMessage', 'star', 'fetchMessageHistory'],
        names: ['StarredMessageKey', 'SendGroupHistoryOptions', 'SendGroupHistoryResult']
      },
      {
        slug: 'chats',
        title: 'Chat and contact methods',
        sidebarTitle: 'Chats and contacts',
        description: 'Change chats, look people up, and show or follow who is online.',
        guides: ['/messaging/chat-management', '/features/contacts', '/features/presence', '/messaging/chat-themes'],
        methods: 'WASocketChats',
        first: ['chatModify', 'onWhatsApp', 'sendPresenceUpdate', 'presenceSubscribe', 'profilePictureUrl', 'fetchStatus'],
        names: [
          'ChatModification', 'LastMessageList', 'Chat', 'ChatUpdate', 'Contact', 'ContactNumberChange', 'ContactLidChange',
          'OnWhatsAppResult', 'WAPresence', 'PresenceData', 'ReportChatOptions', 'ReportChatResult', 'ResolvedUsername',
          'getChatThemeChange'
        ],
        files: ['Types/ChatTheme.ts']
      },
      {
        slug: 'groups',
        title: 'Group methods',
        sidebarTitle: 'Groups',
        description: 'Create groups, manage members and invites, and change settings.',
        guides: ['/features/groups', '/features/group-invites', '/features/group-history'],
        methods: 'WASocketGroups',
        first: ['groupCreate', 'groupMetadata', 'groupFetchAllParticipating', 'groupParticipantsUpdate', 'groupUpdateSubject', 'groupUpdateDescription', 'groupSettingUpdate', 'groupInviteCode', 'groupRevokeInvite', 'groupGetInviteInfo', 'groupJoinByCode', 'groupLeave', 'groupRequestParticipantsList', 'groupRequestParticipantsUpdate', 'groupToggleEphemeral', 'groupMemberAddMode', 'groupJoinApprovalMode'],
        files: ['Types/GroupMetadata.ts', 'WASocket/groups.ts']
      },
      {
        slug: 'communities',
        title: 'Community methods',
        sidebarTitle: 'Communities',
        description: 'Create communities, link groups to them and manage their members.',
        guides: ['/features/communities'],
        methods: 'WASocketCommunities',
        first: ['communityCreate', 'communityMetadata', 'communityFetchAllParticipating', 'communityCreateGroup', 'communityLinkGroup', 'communityUnlinkGroup', 'communitySubgroups', 'communityLeave'],
        files: ['WASocket/communities.ts']
      },
      {
        slug: 'channels',
        title: 'Channel methods',
        sidebarTitle: 'Channels',
        description: 'Create, follow and manage channels, which the code calls newsletters.',
        guides: ['/features/newsletters'],
        methods: 'WASocketNewsletters',
        first: ['newsletterCreate', 'newsletterMetadata', 'newsletterFollow', 'newsletterUnfollow', 'newsletterFetchMessages', 'newsletterReactMessage'],
        names: ['NewsletterMetadata', 'NewsletterUpdate', 'NewsletterViewRole', 'NewsletterCreateResponse']
      },
      {
        slug: 'account',
        title: 'Account methods',
        sidebarTitle: 'Your account',
        description: 'Your profile, username, privacy settings and Status audience.',
        guides: ['/features/profile', '/features/usernames', '/features/privacy', '/features/broadcasts-stories'],
        methods: 'WASocketAccount',
        names: [
          'validateUsername', 'normalizeUsername', 'UsernameValidationError', 'UsernameErrorCode', 'resolveStatusAudience',
          'StatusAudienceOptions', 'UsernameState', 'UsernameInfo', 'UsernameAvailability', 'UsernameUpdate', 'PrivacyExceptions',
          'PrivacyExceptionUser', 'WAPrivacyExceptionCategory', 'WAPrivacyValue', 'WAPrivacyOnlineValue', 'WAPrivacyGroupAddValue',
          'WAPrivacyCallValue', 'WAPrivacyMessagesValue', 'WAReadReceiptsValue'
        ],
        files: ['Types/AccountNotice.ts']
      },
      {
        slug: 'business',
        title: 'Business methods',
        sidebarTitle: 'Business',
        description: 'Business profile, catalog, orders, labels, quick replies and chat assignment.',
        guides: ['/features/business', '/features/labels', '/features/chat-assignment'],
        methods: 'WASocketBusiness',
        names: ['WABusinessProfile', 'WABusinessHoursConfig'],
        files: ['Types/Bussines.ts', 'Types/Product.ts', 'Types/Label.ts', 'Types/LabelAssociation.ts', 'Types/BusinessAgent.ts']
      },
      {
        slug: 'calls',
        title: 'Call methods',
        sidebarTitle: 'Calls',
        description: 'Create call links and reject calls. baileys-voip answers and places them.',
        guides: ['/calls/overview', '/calls/call-events'],
        methods: 'WASocketCalls',
        names: ['CALL_AUDIO_PREFIX', 'CALL_VIDEO_PREFIX'],
        files: ['Types/Call.ts']
      },
      {
        slug: 'connection',
        title: 'Connection methods',
        sidebarTitle: 'Connection',
        description: 'Connect, log in, disconnect, and check the limits of the account.',
        guides: ['/concepts/connection', '/authentication/pairing-code', '/features/account-limits'],
        methods: 'WASocketConnection',
        first: ['requestPairingCode', 'logout', 'connect', 'disconnect', 'waitForConnectionUpdate', 'ev', 'user'],
        names: ['DisconnectReason', 'getNewChatQuota', 'LoginFailure', 'LoginFailureKind', 'SocketEndHandler'],
        files: ['Types/State.ts']
      }
    ]
  },
  {
    group: 'Messages',
    pages: [
      {
        slug: 'message-content',
        title: 'Message content',
        description: 'Everything sendMessage() can send.',
        guides: ['/messaging/sending-messages', '/messaging/media-messages', '/messaging/message-actions'],
        names: [
          'AnyMessageContent', 'AnyRegularMessageContent', 'AnyMediaMessageContent', 'RawMessage', 'RawMediaUpload', 'RawThumbnailUpload', 'WAMediaUpload', 'WAMediaPayloadURL',
          'WAMediaPayloadStream', 'AlbumMessageOptions', 'StickerPackOptions', 'StickerPackSticker', 'StickerReactionContent',
          'CaptionEditOptions', 'CommentOptions', 'GroupInviteInfo', 'GroupMention', 'ButtonReplyInfo', 'WASendableProduct',
          'WALocationMessage', 'WAUrlInfo'
        ]
      },
      {
        slug: 'send-options',
        title: 'Send options',
        description: 'The third argument of sendMessage(): quoting, scheduling, Status audience and more.',
        guides: ['/messaging/sending-messages', '/features/broadcasts-stories'],
        names: ['MiscMessageGenerationOptions', 'MessageSendOverrides', 'StatusAudience', 'MessageRelayOptions', 'MinimalMessage']
      },
      {
        slug: 'polls-and-events',
        title: 'Polls and events',
        description: 'Create polls and events, and count votes and answers.',
        guides: ['/messaging/polls-and-events'],
        names: [
          'PollMessageOptions', 'PollVoteOptions', 'PollAddOptionOptions', 'EventMessageOptions', 'EventResponseOptions',
          'EventEditOptions', 'validatePoll', 'validateEvent', 'ContentProblem', 'getAggregateVotesInPollMessage',
          'getAggregateResponsesInEventMessage', 'getPollCreationMessage', 'updateMessageWithPollUpdate',
          'updateMessageWithPollAddOption', 'updateMessageWithEventResponse'
        ],
        files: ['Types/EventNotification.ts']
      },
      {
        slug: 'interactive-messages',
        title: 'Interactive messages',
        description: 'Buttons, lists, carousels and forms, and the answers to them.',
        guides: ['/messaging/interactive-messages', '/messaging/forms'],
        names: [
          'InteractiveMessageContent', 'ButtonsMessageContent', 'ListMessageContent', 'TemplateMessageContent',
          'getInteractiveOptions', 'InteractiveOption', 'getInteractiveResponse', 'InteractiveResponse'
        ],
        files: ['Types/Interactive.ts']
      },
      {
        slug: 'payment-buttons',
        title: 'Payment buttons',
        description: 'Pix, boleto and the other payment buttons.',
        guides: ['/messaging/payment-buttons'],
        names: ['makePixCode'],
        files: ['Types/Payment.ts']
      },
      {
        slug: 'received-messages',
        title: 'Received messages',
        description: 'The shape of a message you receive, its key and its status.',
        guides: ['/messaging/receiving-messages', '/concepts/message-delivery'],
        names: [
          'WAMessage', 'WAMessageKey', 'WAMessageContent', 'WAMessageUpdate', 'WAMessageStatus', 'WAMessageStubType',
          'MessageUpsertType', 'MessageReceiptType', 'MessageUserReceipt', 'MessageUserReceiptUpdate', 'WAMessageAddressingMode',
          'WAContextInfo', 'WATextMessage', 'WAContactMessage', 'WAContactsArrayMessage', 'WAGenericMediaMessage', 'MessageType'
        ]
      }
    ]
  },
  {
    group: 'Helpers',
    pages: [
      {
        slug: 'message-helpers',
        title: 'Message helpers',
        description: 'Read a message, and apply edits, reactions and receipts to the ones you store.',
        guides: ['/messaging/receiving-messages', '/messaging/message-actions', '/concepts/data-store'],
        names: [
          'getContentType', 'normalizeMessageContent', 'extractMessageContent', 'isRealMessage', 'getChatId', 'getKeyAuthor',
          'getDevice', 'applyMessageEdit', 'updateMessageWithReaction', 'updateMessageWithReceipt', 'getPinUpdate', 'PinUpdate',
          'WEB_PIN_DURATION', 'WA_DEFAULT_EPHEMERAL', 'getKeepUpdate', 'KeepUpdate', 'getStickerReaction', 'StickerReaction',
          'getForwardInfo', 'ForwardInfo', 'ForwardBlockReason', 'getStatusMention', 'isGroupStatusMessage', 'generateMessageIDV2',
          'selectGroupHistoryMessages', 'SelectGroupHistoryOptions'
        ]
      },
      {
        slug: 'media',
        title: 'Media helpers',
        sidebarTitle: 'Media',
        description: 'Download files, read sticker packs, and check a voice note before you send it.',
        guides: ['/messaging/downloading-media', '/messaging/media-messages'],
        names: [
          'downloadMediaMessage', 'downloadContentFromMessage', 'readStickerPack', 'getVoiceNoteIssues', 'getUrlInfo',
          'DownloadMediaMessageContext', 'MediaDownloadOptions', 'DownloadableMessage', 'MediaType', 'ReceivedStickerPack',
          'ReceivedStickerPackSticker', 'VoiceNoteIssue', 'URLGenerationOptions', 'WAMediaUploadFunction', 'MediaConnInfo'
        ]
      },
      {
        slug: 'jids',
        title: 'JIDs',
        description: 'Read, build and compare the IDs of people, groups and channels.',
        guides: ['/concepts/jids'],
        names: [
          'jidNormalizedUser', 'areJidsSameUser', 'jidDecode', 'jidEncode', 'transferDevice', 'isPnUser', 'isLidUser', 'isJidGroup',
          'isJidNewsletter', 'isJidBroadcast', 'isJidStatusBroadcast', 'isJidBot', 'isJidMetaAI', 'isHostedPnUser', 'isHostedLidUser',
          'LIDMapping', 'FullJid', 'JidWithDevice', 'JidServer'
        ],
        files: ['WABinary/jid-utils.ts']
      },
      {
        slug: 'utilities',
        title: 'Utilities',
        description: 'Small helpers for time and numbers.',
        names: ['delay', 'toNumber', 'unixTimestampSeconds', 'TimeMs']
      }
    ]
  },
  {
    group: 'Internals',
    internal: true,
    pages: [
      {
        slug: 'internals/socket',
        title: 'Low-level socket',
        description: 'Socket methods that send raw nodes, sessions and app state.',
        guides: ['/advanced/custom-functionality', '/concepts/app-state'],
        methods: 'WASocketAdvanced',
        files: ['WASocket/advanced.ts', 'WASocket/connection.ts']
      },
      {
        slug: 'internals/binary-nodes',
        title: 'Binary nodes',
        description: 'Encode, decode and read the nodes WhatsApp sends.',
        guides: ['/advanced/custom-functionality'],
        files: ['WABinary/', 'Utils/stanza-ack.ts']
      },
      {
        slug: 'internals/usync',
        title: 'USync',
        description: 'The queries behind onWhatsApp(), device lists and usernames.',
        guides: ['/advanced/usync'],
        files: ['WAUSync/', 'Types/USync.ts']
      },
      {
        slug: 'internals/message-building',
        title: 'Message building',
        description: 'What sendMessage() uses to turn your content into a protobuf message.',
        guides: ['/advanced/interactive-internals', '/advanced/custom-functionality'],
        files: [
          'Utils/messages.ts', 'Utils/interactive-messages.ts', 'Utils/message-addon-send.ts', 'Utils/group-status.ts',
          'Utils/status-audience.ts', 'Utils/link-preview.ts', 'Utils/content-checks.ts', 'Types/Message.ts', 'Types/MessageAssociation.ts'
        ]
      },
      {
        slug: 'internals/message-decryption',
        title: 'Message decryption',
        description: 'Decrypt messages, votes, edits, scheduled messages and other add-ons.',
        guides: ['/advanced/encrypted-addons', '/concepts/message-delivery'],
        files: [
          'Utils/message-addon.ts', 'Utils/decode-wa-message.ts', 'Utils/process-message.ts', 'Utils/message-secret-crypto.ts',
          'Utils/message-secret-store.ts', 'Utils/scheduled-messages.ts', 'Utils/message-retry-manager.ts', 'Utils/event-notifications.ts'
        ]
      },
      {
        slug: 'internals/media',
        title: 'Media internals',
        description: 'Encrypt, upload, download and inspect files.',
        files: ['Utils/messages-media.ts']
      },
      {
        slug: 'internals/history',
        title: 'History internals',
        description: 'Download and process history, and the history shared with new group members.',
        guides: ['/concepts/history-sync', '/features/group-history'],
        files: ['Utils/history.ts', 'Utils/group-history.ts']
      },
      {
        slug: 'internals/app-state',
        title: 'App state internals',
        description: 'Encode, decode and check the patches that sync chats and settings.',
        guides: ['/concepts/app-state'],
        files: ['Utils/chat-utils.ts', 'Utils/lt-hash.ts', 'Types/Chat.ts']
      },
      {
        slug: 'internals/signal',
        title: 'Signal and login',
        description: 'Pre-keys, Signal sessions, the Noise handshake and pairing.',
        files: [
          'Utils/signal.ts', 'Types/Signal.ts', 'Types/Auth.ts', 'Utils/auth-utils.ts', 'Utils/tc-token-utils.ts',
          'Utils/identity-change-handler.ts', 'Utils/noise-handler.ts', 'Utils/validate-connection.ts',
          'Utils/companion-reg-client-utils.ts', 'Utils/browser-utils.ts', 'Utils/use-sqlite-auth-state.ts', 'Types/index.ts'
        ]
      },
      {
        slug: 'internals/crypto',
        title: 'Crypto',
        description: 'AES, HMAC, hashes and Curve25519 as Baileys uses them.',
        files: ['Utils/crypto.ts', 'baileys_core.d.ts']
      },
      {
        slug: 'internals/telemetry',
        title: 'Telemetry',
        description: 'Encode the usage statistics that WhatsApp Web sends.',
        files: ['WAM/']
      },
      {
        slug: 'internals/constants',
        title: 'Constants',
        description: 'Timeouts, limits, query IDs and protocol values.',
        files: ['Defaults/index.ts', 'Types/Mex.ts']
      },
      {
        slug: 'internals/other',
        title: 'Other internals',
        description: 'Everything else the package exports for its own use.',
        rest: true
      }
    ]
  }
]

const voip = [
  {
    group: 'Calls',
    pages: [
      {
        slug: 'call-manager',
        title: 'Call manager',
        description: 'Place, receive and join calls on a socket.',
        guides: ['/calls/overview', '/calls/answering-and-placing', '/calls/group-calls'],
        names: ['createCallManager', 'CallManager', 'IncomingCall'],
        files: ['src/manager.ts']
      },
      {
        slug: 'call',
        title: 'Call',
        description: 'One call: its state, its media and what you can do in it.',
        guides: ['/calls/answering-and-placing'],
        names: ['Call', 'CallStatus', 'entersState'],
        files: ['src/call.ts']
      },
      {
        slug: 'group-calls',
        title: 'Group calls and links',
        description: 'Participants, call links and the waiting room.',
        guides: ['/calls/group-calls'],
        files: ['src/wire.ts']
      }
    ]
  },
  {
    group: 'Media',
    pages: [
      {
        slug: 'audio',
        title: 'Audio',
        description: 'Play files and streams into a call.',
        guides: ['/calls/audio'],
        names: ['createAudioPlayer', 'createAudioResource', 'AudioPlayer', 'AudioResource'],
        files: ['src/player.ts', 'src/resource.ts', 'src/audio.ts']
      },
      {
        slug: 'video',
        title: 'Video',
        description: 'Send H.264 video, and save the video you receive.',
        guides: ['/calls/video'],
        names: ['createVideoPlayer', 'createVideoResource', 'VideoPlayer', 'VideoResource', 'createVideoFileWriter'],
        files: ['src/video-player.ts', 'src/video.ts']
      },
      {
        slug: 'receiving',
        title: 'Received media',
        description: 'Listen to and watch the people in the call.',
        guides: ['/calls/audio', '/calls/video'],
        names: ['CallReceiver', 'VideoReceiver', 'SpeakingMap'],
        files: ['src/receiver.ts', 'src/video-receiver.ts']
      }
    ]
  },
  {
    group: 'Internals',
    internal: true,
    pages: [
      {
        slug: 'internals/relay',
        title: 'Relay connection',
        description: 'How the media of a call reaches WhatsApp, and how to replace it.',
        guides: ['/calls/under-the-hood'],
        files: ['src/host.ts', 'src/relay/']
      },
      {
        slug: 'internals/h264',
        title: 'H.264',
        description: 'Split an H.264 stream into frames.',
        guides: ['/calls/video'],
        files: ['src/annexb.ts']
      },
      { slug: 'internals/other', title: 'Other internals', description: 'Everything else the package exports.', rest: true }
    ]
  }
]

const core = [
  {
    group: 'Protocol',
    pages: [
      {
        slug: 'binary-nodes',
        title: 'Binary nodes',
        description: 'Encode and decode the nodes WhatsApp Web speaks.',
        guides: ['/core/overview', '/core/usage'],
        names: ['encodeNode', 'decodeNode', 'InternalBinaryNode', 'BinaryNode', 'getWAConnHeader']
      },
      {
        slug: 'noise',
        title: 'Noise session',
        description: 'The encrypted connection to WhatsApp: handshake and frames.',
        guides: ['/core/usage'],
        names: ['NoiseSession']
      },
      {
        slug: 'app-state',
        title: 'App state',
        description: 'Decode, check and hash the patches that sync chats and settings.',
        guides: ['/core/usage'],
        names: [
          'expandAppStateKeys', 'processAppStateSnapshot', 'processAppStatePatch', 'AppStateBatch', 'ExpandedAppStateKeys',
          'LTHashState', 'LTHashAntiTampering', 'generateContentMac', 'generateIndexMac', 'generatePatchMac', 'generateSnapshotMac'
        ]
      }
    ]
  },
  {
    group: 'Encryption',
    pages: [
      {
        slug: 'signal-sessions',
        title: 'Signal sessions',
        description: 'Encrypt and decrypt on a snapshot of the keys, without a store.',
        guides: ['/core/usage', '/libsignal/overview'],
        names: [
          'encryptWithSnapshot', 'decryptWhisperWithSnapshot', 'decryptPreKeyWithSnapshot', 'processBundleWithSnapshot',
          'ProtocolAddress', 'SignalSnapshot', 'SignalChanges', 'EncryptOutput', 'DecryptOutput', 'BundleOutput', 'SnapshotBundle',
          'SnapshotBundlePreKey', 'SnapshotBundleSignedPreKey', 'SnapshotKeyPair', 'SnapshotPreKey', 'SnapshotSignedPreKey', 'SessionRecord'
        ]
      },
      {
        slug: 'group-encryption',
        title: 'Group encryption',
        description: 'Sender keys, with a store you provide.',
        guides: ['/libsignal/groups'],
        names: ['GroupSessionBuilder', 'GroupCipher', 'SenderKeyName', 'SenderKeyDistributionMessage', 'SenderKeyRecord', 'SignalStorage']
      },
      {
        slug: 'keys',
        title: 'Keys and hashes',
        description: 'Curve25519 keys and signatures, HKDF and MD5.',
        guides: ['/core/usage'],
        names: [
          'generateKeyPair', 'generateIdentityKeyPair', 'generatePreKey', 'generateSignedPreKey', 'generateRegistrationId',
          'getPublicFromPrivateKey', 'calculateAgreement', 'calculateSignature', 'verifySignature', 'hkdf', 'md5', 'KeyPair',
          'PreKey', 'SignedPreKey', 'HkdfInfo'
        ]
      },
      {
        slug: 'message-secrets',
        title: 'Message secrets',
        description: 'Encrypt and decrypt votes, reactions, edits and messages to bots.',
        guides: ['/advanced/encrypted-addons'],
        names: [
          'encryptAddon', 'decryptAddon', 'decryptAddonWithCandidates', 'deriveAddonKey', 'encryptBotMessage', 'decryptBotMessage',
          'decryptBotMessageWithCandidates', 'deriveBotMessageKey', 'deriveBotMessageSecret', 'MessageSecretDecryptResult'
        ]
      }
    ]
  },
  {
    group: 'Runtime',
    pages: [
      {
        slug: 'runtime',
        title: 'Logging and features',
        description: 'Send the logs of the core to your logger, and see what the build includes.',
        guides: ['/core/loading'],
        names: ['setLogger', 'updateLogger', 'hasLogger', 'logMessage', 'ILogger', 'getEnabledFeatures', 'EnabledFeatures', '__wasmSimdActive']
      },
      {
        slug: 'legacy-records',
        title: 'Legacy records',
        description: 'Convert sessions and sender keys that older libraries wrote.',
        guides: ['/libsignal/migrate'],
        names: [
          'importLegacySessionRecordV1', 'projectLegacySessionRecordV1', 'projectLegacySenderKeyRecordV1', 'readSessionSkippedKeyLimit'
        ],
        rest: true
      }
    ]
  }
]

const libsignal = [
  {
    group: 'libsignal',
    pages: [
      {
        slug: 'sessions',
        title: 'Sessions',
        description: 'Start a session, encrypt and decrypt.',
        guides: ['/libsignal/overview'],
        names: ['processPreKeyBundle', 'encrypt', 'decrypt', 'hasSession', 'deleteSession', 'EncryptedMessage', 'MessageType', 'PreKeyBundle', 'SignalOptions', 'SignalLogger'],
        files: ['src/session.ts']
      },
      {
        slug: 'groups',
        title: 'Groups',
        description: 'Encrypt for a group with sender keys.',
        guides: ['/libsignal/groups'],
        files: ['src/group.ts']
      },
      {
        slug: 'keys',
        title: 'Keys and addresses',
        description: 'Generate keys, and name a device.',
        guides: ['/libsignal/overview'],
        files: ['src/keys.ts', 'src/address.ts']
      },
      {
        slug: 'store',
        title: 'Store',
        description: 'What your storage has to do.',
        guides: ['/libsignal/store'],
        names: ['SessionStore', 'SenderKeyStore', 'SignalStore', 'SignalWrites', 'StoredSession', 'LocalIdentity', 'KeyPair', 'SignedPreKeyPair', 'RecordRef', 'RecordType', 'MaybePromise'],
        rest: true
      },
      {
        slug: 'errors',
        title: 'Errors',
        description: 'The errors an operation throws, and their codes.',
        guides: ['/libsignal/errors'],
        names: ['SignalError', 'UntrustedIdentityError', 'isSignalError', 'SignalErrorCode']
      }
    ]
  },
  {
    group: 'Other entry points',
    pages: [
      {
        slug: 'crypto',
        title: 'libsignal/crypto',
        description: 'AES, HMAC, SHA-512 and HKDF, on node:crypto.',
        module: 'libsignal/crypto',
        files: ['src/crypto.ts']
      },
      {
        slug: 'curve',
        title: 'libsignal/curve',
        description: 'Curve25519 keys, agreement and signatures.',
        module: 'libsignal/curve',
        files: ['src/curve.ts']
      },
      {
        slug: 'session-format',
        title: 'libsignal/session-format',
        description: 'Inspect and convert the sessions in your store.',
        guides: ['/libsignal/migrate'],
        module: 'libsignal/session-format',
        files: ['src/session-format.ts', 'src/legacy-session.ts', 'src/legacy-session-codec.ts']
      }
    ]
  }
]

export const PAGES = { baileys, 'baileys-voip': voip, 'baileys-core': core, libsignal }

// Exported names that are of no use to anyone: test hooks and the glue wasm-bindgen generates.
export const HIDDEN = {
  baileys: ['__testOnly_ivForCounter', 'default'],
  'baileys-core': ['InitInput', 'InitOutput', 'SyncInitInput', 'initSync', 'default', '_serializeIdentityKeyPair']
}
