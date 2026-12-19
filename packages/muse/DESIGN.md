# baileys-muse: design

## Goal

Expose WhatsApp's Muse / Hatch AI agent protocol as a clean, zero-native-dependency plugin on top of Baileys (`^7.2.0`). Baileys remains the sole owner of the WhatsApp WebSocket, Noise transport, Signal sessions, and App State SyncD; `baileys-muse` attaches through a minimal `MuseHost` seam.

## Architecture

### Host seam (`src/host.ts` and `src/baileys-host.ts`)

All protocol logic (`crypto.ts`, `syncd.ts`, `wire.ts`, `graphql.ts`, `media.ts`, `manager.ts`) depends only on `MuseHost` and `MuseKeyStore`. `createBaileysMuseHost(sock)` adapts a live `WASocket` to `MuseHost`:

| Host method | Baileys implementation |
| --- | --- |
| `ownLid()` / `ownPn()` | `jidNormalizedUser(authState.creds.me.{lid,id})` |
| `getSignedDeviceIdentity()` | `encodeSignedDeviceIdentity(authState.creds.account, true)` |
| `ensureBotSession(botJid)` | `validateSession(botJid)` -> `<iq xmlns="encrypt" type="get"><key><user jid="...@bot"/></key></iq>` + `parseAndInjectE2ESessions` |
| `encryptSignal(jid, data)` | `signalRepository.encryptMessage` |
| `watchAck(stanzaId, timeoutMs)` | `ws.on('TAG:' + stanzaId)` + `connection.update` cleanup + `DOMException('TimeoutError')` |
| `resyncAppState(force)` | resets `app-state-sync-version` for `ALL_WA_PATCH_NAMES` when `force = true` (forcing full snapshot download on already-synced sessions), then calls `sock.resyncAppState(ALL_WA_PATCH_NAMES, force)` while tracking the host's active resync window |
| `downloadMmsStream(request)` / `downloadMms(request)` | `downloadContentFromMessage` |
| `uploadMms(request)` | `encryptedStream` + `sock.waUploadToServer` mapping `ptt -> audio` and `ptv -> video` for `MEDIA_PATH_MAP` compatibility (cleans up temp encrypted file in `finally`) |
| `onMsmsg` / `onReceipt` | `ws.on('CB:message')` / `ws.on('CB:receipt')` filtered to `@bot`, returning disposers |
| `onSyncDRootSecret` | ref-counted observer on `proto.SyncActionData.decode` extracting `SyncActionValue` field `89`, gated by the host's `resyncAppState` window |

### Asymmetric E2E messaging (WASA outbound vs. `msmsg` inbound)

- **Key synchronization:** The Primary device syncs the 32-byte `root_secret` to Companions via App State SyncD (`SyncActionValue` field `89` -> `WasaRootSecretAction`, indexed by `["wasa_root_secret", "<botJid>"]`).
- **Key derivation:** Two-step HKDF-SHA256 (`salt = 0x00*32`):
  1. `botMessageKey = HKDF-SHA256(rootSecret, "Bot Message", 32)`
  2. `messageKey = HKDF-SHA256(botMessageKey, stanzaId + senderLidJid + botJid, 32)`
  3. Outbound AAD: `UTF8(stanzaId) || 0x00 || UTF8(senderLidJid)`; Inbound `msmsg` AAD: `UTF8(stanzaId) || 0x00 || UTF8(botJid)`.
- **Outbound (`Companion -> @bot`):** The inner `proto.Message` (`conversation`, `imageMessage`, `documentMessage`, `audioMessage`, `videoMessage`, `stickerMessage`, or `ptvMessage` + `botMetadata.{timezone,capabilityMetadata}`) is encrypted with AES-256-GCM into `proto.Message.secretEncryptedMessage`, then Signal-encrypted for `<botJid>` (with `<device-identity>` attached on `pkmsg`, `type="media"` and `<enc mediatype="...">` for media stanzas). Simultaneously, a plaintext `deviceSentMessage` containing the inner message without `secretEncryptedMessage` is Signal-encrypted for the user's own primary device so the official client renders the sent message cleanly without a compatibility tombstone.
- **Inbound (`@bot -> Companion`):** Arrives in `<enc v="2" type="msmsg">` carrying a `proto.MessageSecretMessage` (`version = 2`, 12-byte IV, AES-256-GCM ciphertext + 16-byte tag).
  - **Padding behavior (live-verified):** Live Muse `msmsg` payloads are unpadded raw protobufs (e.g., trailing ASCII `'4'` = `0x34`). Baileys' `unpadRandomMax16` blindly strips `buf[buf.length - 1]` bytes and corrupts live Muse replies; `decryptMsmsgPayload` therefore keeps `stripValidPkcs7Padding`, which strips valid 1..16-byte PKCS#7 padding when present and preserves unpadded protobufs.
  - `protocolMessage.aiMetadataOperation.hatchMetadataSync.data` -> Hatch JSON control/telemetry events (`agent.status`, `identity.updated`, `channel.bootstrap`, `hitl.approval_record`, `notification`, `activity.updated`, `browser_task.presentation`, `ideas.snapshot`) and correlated RPC responses (`type: "res"`, with optional `body_encoding: "gzip"`).
  - Client-initiated RPCs (`channel.bootstrap`, `hitl.approval.decide`, `hitl.payment.select`, `ideas.execute`) are encoded as `ProtocolMessage(type = AI_METADATA_OPERATION (35))` with `HatchMetadataSync { data, timestampMs, requestId }` (enforcing the 60,000-byte protocol cap) and sealed in WASA `SecretEncryptedMessage` for `@bot`.
  - `richResponseMessage.unifiedResponse.{data,gzipData}` (and `protocolMessage.editedMessage.richResponseMessage`) -> streaming text sections and `passthrough_payload.jarvis_envelope` (`stream_event_row` + `file_metadata[*].encrypted_media`).

### Verified protocol semantics (P1.8)

1. **Media classification (`src/wire.ts`):**
   - `parseRichResponseMessage` first extracts from `jarvis_envelope.file_metadata[*]` (`kind: 'generated'`, `origin: 'file_metadata'`), reading `filename`/`size_bytes`/`mime_type` directly from each `file_metadata` entry.
   - Only when `file_metadata` yields no items does it fall back to recursive scanning (`kind: 'unknown'`, `origin: 'scan'`), without propagating parent `filename`/`mimeType`/`fileLength` into nested objects that carry their own `direct_path`.
   - `identity.updated` tags all extracted descriptors as `kind: 'avatar'`, `origin: 'identity'`.
   - All descriptors receive a deterministic `id` (`hex(fileSha256)` or `sha256(directPath)`) and are deduplicated by `id`.
2. **Cumulative streaming chunks:** Live `first` -> `inner` -> `last` responses confirmed that both `stream_event_row.display_text` and `sections[].view_model.primitive.text` are **cumulative** (each chunk contains the full accumulated text so far).
3. **Question/answer correlation:** Live stanzas confirmed `<meta target_id>` (`targetSecretId`) always equals the `root_secret` carrier stanza ID (not the user's question ID), `session_id` is thread-scoped, and `reply_to_message_id` is empty (`""`). `ask()` and `askStream()` therefore serialize prompts per `botJid` via an internal queue.
4. **Baileys `msmsg` handler overlap (audited, not altered):** In Baileys `7.2.4` (`lib/Socket/messages-recv.js`, `handleBotMessage`), Baileys' own `CB:message` listener inspects `<enc type="msmsg">`, looks up `metaNode.attrs.target_id` in `messageSecretStore`, fails to find the WASA `root_secret`, and sends a NACK (`495` / `MissingMessageSecret`). Mitigating this cleanly requires either injecting WASA secrets into Baileys' store or upstreaming a Baileys `msmsg` / SyncD hook in a follow-up change.
5. **Store isolation & SyncD window:** Store keys for `wasa-root-secret` and `canonical-token` are namespaced by `ownLid ?? ownPn` with transparent fallback to `'default'`. `createBaileysMuseHost()` gates SyncD field-89 delivery to the host's active `resyncAppState()` window; because `proto.SyncActionData.decode` is still a process-global patch, production deployments should run one WhatsApp socket per process.

### Streaming media pipeline (`src/media.ts`)

`downloadMuseMediaStream`, `downloadMuseMedia`, and `downloadMuseMediaToFile` delegate to `host.downloadMmsStream` (`downloadContentFromMessage`), enforce `maxBytes` both before downloading (via `descriptor.fileLength`) and during streaming (actual received byte count), compute SHA-256 incrementally, honor `AbortSignal`, and unlink partial files on any failure.

### Verified protocol semantics (P2.1–P2.7)

1. **Outbound MMS media (`src/baileys-host.ts`, `src/manager.ts`, `src/media.ts`):**
   - Live 1:1 verification confirmed all 7 outbound media types (`image`, `document`, `audio`, `ptt`, `video`, `sticker`, `ptv`).
   - Baileys' `MEDIA_PATH_MAP` does not include `ptt` or `ptv` entries, while `MEDIA_HKDF_KEY_MAPPING` maps `ptt -> Audio` and `ptv -> Video`. `createBaileysMuseHost.uploadMms()` therefore maps `ptt -> audio` and `ptv -> video` for `encryptedStream` / `waUploadToServer`, while preserving `<enc mediatype="ptt"|"ptv">` and `audioMessage.ptt` / `ptvMessage` in the WASA and `deviceSentMessage` protobufs.
2. **Rich response presentation events & resource metadata (`src/wire.ts`, `src/manager.ts`):**
   - For multi-part rich replies (e.g., shopping results), Muse sends a `full` `richResponseMessage` with `stream_event_row.event_name === "delta.presentation"` (carrying `payload.kind === "shopping_results"` and product images) followed by a second `full` `richResponseMessage` with `stream_event_row.event_name === "message.assistant"` (textual summary + `inline_widgets`).
   - `parseRichResponseMessage` exposes `eventName` and `eventPayload`, and parses JSON-stringified `stream_event_row.resources[*].metadata` objects (`domain`, `favicon_url`, etc.). `ask()` and `askStream()` do not terminate early on `delta.presentation`, while `message` / `messages.upsert` still emit both stanzas.
3. **Dynamic identity avatar variants (`src/wire.ts`):**
   - Live `fetchIdentity()` responses include 6 animated video variants (`connecting`, `idle`, `making_something`, `milestone_level_up`, `waiting_for_subagents`, `working`). `MuseIdentityEvent.avatarVideos` preserves all server-returned variants in `Record<string, MuseMediaDescriptor>`.

### Known boundaries (server-side & future scope)

- **Hatch WWW GraphQL mutations & VM tunnel (`HatchGenAbraAccessTokenMutation`, `HatchSubscriptionGetMutation`, `HatchCvmWaitlistGetMutation`):** Live verification (`P2.3`–`P2.5`) confirmed that all 10 implemented WWW GraphQL **queries** (`HatchLinkedStatusGetQuery`, `AiSubscriptionStateQuery`, `WassAccountListProfilesQuery`, `HatchContactsMuseStatusQuery`, `MetaAIVoiceWAOptionsFetchQuery`, `MetaAiCommandGetQuery`, `WAGenAIPresetsQuery`, `PmtaGetAiControlsQuery`, `WamoAfsSubscriptionInfoQuery`) succeed with HTTP 200 over `https://graph.whatsapp.com/graphql`, whereas all `Hatch*` **mutations** return `field_exception` (`1675030`) for Companion Web canonical tokens (`https://graph.facebook.com/graphql` rejects WhatsApp canonical tokens with HTTP 400 code `190`). Consequently, the VM Control/Data Plane tunnel (`hatch-api.meta.ai` / `/v1/noise`) is currently blocked server-side for Companion Web sessions.
- Upstream Baileys hook proposal for unknown SyncD `SyncActionValue` fields and `msmsg` bot message handlers.
