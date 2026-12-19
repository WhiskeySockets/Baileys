# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.1] - 2026-12-18

### Added

- Optional `syncActionData` decoder injection in `createBaileysMuseHost()` and `createMuseManager()` options for sockets backed by a separate protobuf module instance.
- `AbortSignal` propagation in `MmsDownloadRequest` and `downloadMmsStream()`.

### Fixed

- Hardened MMS downloads in `media.ts`: atomic temp-file writes + rename in `downloadMuseMediaToFile()` (preserving existing destination files on error), safe stream disposal without unhandled `error` events on cancellation, premature source-close propagation, and strict validation of empty supplied `fileSha256`.
- Hardened `MuseManager` lifecycle and routing: inbound secret selection via `stanza.targetSecretId`, validation of 32-byte root secrets before caching/emitting `ready`, strict `botJid` matching on store fallback and `fetchIdentity()`, destination resolution before queueing `ask()`/`askStream()`, immediate queue release on terminal `askStream()` replies, post-async `destroyed` rechecks before sending stanzas, and immediate waiter observation during `resyncAppState()`.
- Hardened `graphql.ts`: HTTP `401`/`403` classification before JSON parsing, version-checked token invalidation, and removal of implicit `'default'` token fallback for named accounts.
- Hardened `wire.ts`, `syncd.ts`, `store.ts`, `crypto.ts`, and `baileys-host.ts`: `directPath` leading-slash and 32-byte `mediaKey`/`fileSha256`/`fileEncSha256` validation, `sanitizeLogPayload()` support for JSON array strings and `Uint8Array` values, null-prototype maps for `avatarVideos` and `createMemoryMuseKeyStore().get()`, signed `int64` `epoch` decoding, last-occurrence SyncD `index` semantics, preservation of unpadded protobuf payloads ending in `0x01`, error status on malformed `channel.bootstrap` bodies, and synchronous `try/catch` guards on host callbacks.
- Updated `examples/listen-events.ts`, `examples/media-select.ts`, and `README.md` with root secret initialization, collision-free media filenames, `finally` cleanup, and directory creation.

## [0.3.0] - 2026-12-18

### Added

- Outbound media support in `sendMessage()`, `ask()`, and `askStream()` for `image`, `document`, `audio` (including `ptt`), `video`, `sticker`, and `ptv` payloads via `MuseHost.uploadMms()`, wrapped in WASA `SecretEncryptedMessage` for `@bot` and plaintext `deviceSentMessage` for own primary device.
- Outbound media pre-upload validations (`validateOutboundMedia`, `validateMmsUploadResult`, `DEFAULT_MAX_OUTBOUND_MEDIA_BYTES`) rejecting empty payloads, oversized files, blocked executable MIME types, and invalid MMS upload metadata.
- Client-initiated `hatchMetadataSync` RPC support (`requestMetadata`, `bootstrap`, `fetchIdentity`, `decideApproval`, `selectPayment`, `executeIdea`) with `requestId` correlation, 60,000-byte payload limit, and `body_encoding: "gzip"` response decoding.
- Full `MuseIdentityEvent` avatar variant map (`avatarVideos: Record<string, MuseMediaDescriptor>` preserving all server variants such as `connecting`, `idle`, `making_something`, `milestone_level_up`, `waiting_for_subagents`, `working`), media metadata fields (`sidecarBase64`, `seconds`, `description`, `contentHash`, `thumbnailJpegBase64`), `inlineWidgets` and `resources` on `MuseRichResponse`, `online` on `MuseAgentStatusEvent`, and typed events for all 7 `hatchMetadataSync` control events (`hitl`, `notification`, `activity`, `browserTask`, `ideas`).
- WWW GraphQL metadata queries (`getAiSubscriptionState` including per-benefit `remainingCredits`, `listWassProfiles` including `tos`, `getWassBotProfile`, `getContactsMuseStatus`, `getVoiceOptions`, `getAiCommands`, `getAiControls`, `getWamoSubscriptionInfo`, `getGenAiPresets` and their standalone `fetch*` helpers) with configurable `MUSE_GRAPHQL_DOC_IDS`.
- Exposed `eventName` and `eventPayload` from `jarvis_envelope.stream_event_row` on `MuseRichResponse`.

### Fixed

- Mapped `ptt` to `audio` and `ptv` to `video` when uploading outbound MMS media via `waUploadToServer`, preventing upload host resolution failures for voice notes and video notes.
- Parsed JSON-stringified `metadata` objects inside `stream_event_row.resources` in `parseRichResponseMessage()`.
- Prevented `ask()` and `askStream()` from terminating early on intermediate `delta.presentation` cards (such as shopping results), waiting for the subsequent assistant reply while continuing to emit all messages on `message` / `messages.upsert`.

## [0.2.0] - 2026-12-18

### Added

- High-level messaging and event APIs: `muse.sendMessage({ text }, options?)`, typed `muse.ev` emitter (`messages.upsert`, `messages.update`, `agent.status`, `agent.identity`, `connection.update`), and `muse.askStream(text, options?)` async iterable.
- Media classification and deterministic deduplication on `MuseMediaDescriptor` (`id`, `kind: 'generated' | 'attachment' | 'avatar' | 'unknown'`, `origin: 'file_metadata' | 'identity' | 'scan'`).
- Streaming MMS downloads with `downloadMediaStream()`, `downloadMediaToFile()`, `maxBytes` pre-check and mid-stream enforcement, incremental SHA-256 verification, `AbortSignal`, and automatic cleanup of partial files on failure.
- `debug` event (`MuseDebugEvent` / `MuseDropReason`) replacing silent drops in `handleIncomingMsmsg` with lazy payload sanitization.
- `invalidateCanonicalToken()` and optional `tokenTtlMs` / `ttlMs` support for cached canonical tokens.
- `SelectRootSecretOptions` (`{ strict?: boolean }`) on `selectActiveRootSecret()`.
- Sanitized protocol fixtures under `test/fixtures/`, `examples/media-select.ts`, and GitHub Actions CI workflow (Node 20 & 22).

### Fixed

- Serialized concurrent `ask()` calls per `botJid`, isolated `sendText()`/`sendMessage()` failures to only the failing caller, and replaced per-call `this.on('message')` listeners with an internal waiter set to avoid `MaxListenersExceededWarning`.
- Prevented embedded card avatars and nested thumbnails from polluting `generated` media or inheriting parent `filename`/`mimeType`/`fileLength`.
- Deduplicated concurrent `fetchCanonicalAccessToken()` exchanges into a single MEX nonce trade and invalidated cached tokens on HTTP 401/auth errors without auto-retrying the single-use nonce.
- Namespaced `wasa-root-secret` and `canonical-token` store keys by own account JID (`ownLid ?? ownPn`) with transparent fallback to legacy `'default'` keys.
- Gated SyncD field-89 delivery in `createBaileysMuseHost()` to the host's active `resyncAppState()` window.
- Reset `app-state-sync-version` for all `ALL_WA_PATCH_NAMES` collections when `resyncAppState(true)` is forced, enabling `wasa_root_secret` capture on already-synced sessions with a fresh `MuseKeyStore`.

### Deprecated

- `encryptMsmsgPayload()` is now marked `@internal` and `@deprecated` (kept exported for backwards compatibility with test harnesses).

## [0.1.0] - 2026-12-18

### Added

- Initial release of `wa-muse`: WASA outbound encryption, `msmsg` inbound decryption, App State SyncD field-89 `wasa_root_secret` capture, Hatch control event parsing, `richResponseMessage` parsing, WWW GraphQL `HatchLinkedStatusGetQuery`, and MMS media decryption.
