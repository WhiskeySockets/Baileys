# baileys-muse

Muse / Hatch AI agent plugin for [Baileys](https://github.com/WhiskeySockets/Baileys): WASA end-to-end messaging, `msmsg` streaming responses, real-time agent status and identity events, linked channel inspection, and streaming MMS media decryption.

Baileys stays the owner of the WhatsApp socket, Noise transport, Signal sessions, and App State SyncD. `baileys-muse` attaches to a `WASocket` you already have and adds Muse protocol support without opening a second connection.

## Requirements

- Node.js `>= 20.0.0`
- `baileys ^7.2.0` (peer dependency)
- A WhatsApp account with an active Muse agent linked to it

## Installation

From the monorepo root:

```sh
pnpm install
pnpm build
pnpm --filter baileys-muse build
```

When published:

```sh
pnpm add baileys-muse baileys
```

## Quickstart

```ts
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys'
import { createMuseManager } from 'baileys-muse'

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('./.auth')
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({ version, auth: state })
  const muse = createMuseManager(sock)

  muse.on('ready', (record) => {
    console.log('Muse root secret synced for', record.botJid)
  })

  muse.ev.on('agent.status', (evt) => {
    console.log(`[${evt.sessionId}] ${evt.activityCode}: ${evt.activityText}`)
  })

  muse.on('error', (err) => {
    console.error('Muse error:', err)
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      const statusCode = (
        lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      )?.output?.statusCode
      muse.destroy()
      if (statusCode === DisconnectReason.restartRequired) {
        await start()
      }
      return
    }

    if (connection === 'open') {
      try {
        const reply = await muse.ask('Hello! Reply in one short sentence.', { timeoutMs: 60_000 })
        console.log('Reply:', reply.text)
      } finally {
        muse.destroy()
        sock.end(undefined)
      }
    }
  })
}

await start()
```

## Sending Messages & Streaming

### `muse.sendMessage(content, options?)` / `muse.sendText(text, options?)`

Sends a WASA end-to-end encrypted message to the linked `@bot` JID (`SecretEncryptedMessage` inside Signal) and simultaneously sends a plaintext `deviceSentMessage` to your own primary device so the official WhatsApp client renders the message cleanly without a compatibility tombstone. `sendText(text, options)` is an alias for `sendMessage({ text }, options)`.

`sendMessage()`, `ask()`, and `askStream()` support text as well as outbound MMS media (`image`, `document`, `audio` / `ptt`, `video`, `sticker`, and `ptv`):

```ts
const sent = await muse.sendMessage(
  { text: 'Summarize my last note' },
  { timezone: 'UTC', ackTimeoutMs: 15_000, syncOwnDevice: true },
)
console.log(sent.stanzaId, sent.botJid, sent.ack)

const imgReply = await muse.ask({
  image: pngBytes,
  mimetype: 'image/png',
  caption: 'Describe this image in one sentence.',
})

const docReply = await muse.ask({
  document: txtBytes,
  mimetype: 'text/plain',
  fileName: 'notes.txt',
  caption: 'Summarize this file.',
})
```

### `muse.ask(prompt, options?)` & `muse.askStream(prompt, options?)`

- `ask()` sends `prompt` (text string or `MuseMessageContent`) and resolves with the final `MuseIncomingMessage` (`edit="last"` or `edit="full"`). When Muse emits an intermediate `eventName === 'delta.presentation'` card (such as shopping product cards) before the assistant's textual summary, `ask()` defers past `delta.presentation` and resolves on the subsequent `message.assistant` reply while `message` and `messages.upsert` still emit both.
- `askStream()` returns an `AsyncIterable<MuseMessage>` yielding each cumulative streaming update (`status: 'streaming'`, including any intermediate `delta.presentation` cards and their media) followed by the final reply (`status: 'final'`).
- Rich responses expose structured `resources` (including parsed JSON `metadata` such as `domain` and `favicon_url`), `inlineWidgets`, `eventName`, and `eventPayload` alongside `text`, `sections`, and `media`.
- Concurrent `ask()` / `askStream()` calls targeting the same `botJid` are serialized automatically so replies never cross wires.

```ts
for await (const chunk of muse.askStream('Explain WASA in two sentences', { timeoutMs: 60_000 })) {
  console.log(`[${chunk.status}]`, chunk.text)
}
```

## Events (`muse.ev` and `MuseManager`)

`muse.ev` exposes typed lifecycle and message events in parallel with `MuseManager`'s direct `EventEmitter` events:

| `muse.ev` event | Direct event | Payload | Description |
| --- | --- | --- | --- |
| `messages.upsert` | `message` | `{ messages: MuseMessage[], type: 'notify' }` / `MuseIncomingMessage` | Final assistant reply (`edit="last"` / `edit="full"`). |
| `messages.update` | `stream` | `MuseMessage[]` / `MuseIncomingMessage` | Intermediate cumulative streaming chunks (`edit="first"` / `edit="inner"`). |
| `agent.status` | `status` | `MuseAgentStatusEvent` | Real-time agent telemetry (`activityCode`, `activityText`, `sessionId`, `seq`). |
| `agent.identity` | `identity` | `MuseIdentityEvent` | Agent profile/avatar update (`media` tagged `kind: 'avatar'`). |
| `connection.update` | — | `{ connected: boolean }` | Socket open/close state from the attached host. |
| — | `ready` | `WasaRootSecretRecord` | Active 32-byte WASA `root_secret` captured from SyncD field `89`. |
| — | `bootstrap` | `MuseBootstrapEvent` | `channel.bootstrap` response listing accepted event streams. |
| — | `hitl` | `MuseHitlApprovalEvent` | HITL approval request/update (`approvalId`, `status`, `decisionOptions`, `payload`). |
| — | `notification` | `MuseNotificationEvent` | In-channel agent notification (`title`, `body`, `notificationType`, `expiresAtMs`). |
| — | `activity` | `MuseActivityUpdatedEvent` | Activity update (`activity.updated`). |
| — | `browserTask` | `MuseBrowserTaskEvent` | Agent browser task presentation (`browser_task.presentation`). |
| — | `ideas` | `MuseIdeasSnapshotEvent` | Ideas snapshot (`ideas.snapshot`). |
| — | `event` | `MuseGenericControlEvent` | Other Hatch control events. |
| — | `receipt` | `StanzaAckEvent` | Delivery and `read` receipts from `@bot`. |
| — | `debug` | `MuseDebugEvent` | Sanitized diagnostic reasons for dropped/unhandled stanzas (`no_root_secret`, `decrypt_failed`, `unknown_control_event`, etc.). Zero overhead when no listener is attached. |
| — | `error` | `Error` | Asynchronous errors raised while handling incoming stanzas. |

## Downloading Media (Selective & Streaming)

Media is **never** downloaded automatically. Every `MuseMediaDescriptor` includes a deterministic `id`, `kind` (`'generated' | 'attachment' | 'avatar' | 'unknown'`), and `origin` (`'file_metadata' | 'identity' | 'scan'`), so you can filter explicitly before downloading:

```ts
import fs from 'node:fs/promises'

await fs.mkdir('./out', { recursive: true })

muse.ev.on('messages.upsert', async ({ messages }) => {
  for (const msg of messages) {
    const generated = msg.media.filter((item) => item.kind === 'generated')
    for (const item of generated) {
      const result = await muse.downloadMediaToFile(item, `./out/${item.id.slice(0, 12)}.bin`, {
        maxBytes: 10 * 1024 * 1024,
        verifyHash: true,
      })
      console.log('Saved', result.bytesWritten, 'bytes, sha256=', result.sha256)
    }
  }
})
```

Available download helpers:

- `muse.downloadMedia(desc, { maxBytes?, verifyHash?, signal? })` -> `Promise<Uint8Array>`
- `muse.downloadMediaStream(desc, { maxBytes?, signal? })` -> `Promise<Readable>`
- `muse.downloadMediaToFile(desc, filePath, { maxBytes?, verifyHash?, signal? })` -> `Promise<{ bytesWritten, sha256 }>` (deletes partial files automatically on hash mismatch, size limit, or abort)

## Metadata RPCs, Identity & HITL

Request agent metadata and act on HITL approvals on demand over WASA-encrypted `hatchMetadataSync` (`ProtocolMessage` type `35`):

```ts
// Pull agent name, static avatar, and all animated video variants (e.g. connecting, idle, making_something, milestone_level_up, waiting_for_subagents, working) on demand
const identity = await muse.fetchIdentity()
console.log(identity.name, Object.keys(identity.avatarVideos))
if (identity.avatarStatic) {
  const webpBytes = await muse.downloadMedia(identity.avatarStatic)
}

// Bootstrap agent status, identity, and pending HITL approvals
const boot = await muse.bootstrap(['agent.status', 'identity.updated', 'hitl.snapshot'])

// Respond to an incoming HITL approval request
muse.on('hitl', async (approval) => {
  await muse.decideApproval({
    approvalId: approval.approvalId,
    decision: 'allow_once',
  })
})
```

Available RPC helpers:

- `muse.requestMetadata(method, params?, options?)` -> `Promise<MuseRpcResult>` (60,000-byte limit, `requestId` correlation, gzip response support)
- `muse.bootstrap(sections?, options?)` -> `Promise<MuseBootstrapEvent>`
- `muse.fetchIdentity(options?)` -> `Promise<MuseIdentityEvent>`
- `muse.decideApproval({ approvalId, decision, alwaysScope?, credentialId? }, options?)` -> `Promise<MuseRpcResult>`
- `muse.selectPayment({ approvalId, paymentId }, options?)` -> `Promise<MuseRpcResult>`
- `muse.executeIdea(params, options?)` -> `Promise<MuseRpcResult>`

## Account Status, Subscription Credits, WASS Profiles & GraphQL `doc_id` Overrides

```ts
const status = await muse.getLinkedStatus()
console.log(status.isPaired, status.channelFbid, status.vmType, status.vmState)

const sub = await muse.getAiSubscriptionState()
console.log(sub.tierFriendlyName, sub.remainingCredits, sub.refreshCreditsDate)

const profiles = await muse.listWassProfiles('MUSE')
const contacts = await muse.getContactsMuseStatus([{ recipientLid: '123456@lid' }])
const voices = await muse.getVoiceOptions()
const commands = await muse.getAiCommands()
const controls = await muse.getAiControls()
const wamo = await muse.getWamoSubscriptionInfo()
const presets = await muse.getGenAiPresets()
```

`getLinkedStatus()` exchanges an ephemeral RSA-2048 key over `<iq xmlns="w:mex">` (`WWWTradeNonceForAccessTokens`) once (deduplicated across concurrent calls) and caches the Canonical User Access Token in `MuseKeyStore`. If GraphQL returns HTTP 401/auth error, the cached token is invalidated without auto-retrying the single-use nonce.

If Meta rotates persisted GraphQL `doc_id`s in a future WhatsApp release, override them without waiting for a new package release:

```ts
const muse = createMuseManager(sock, {
  docIds: {
    WWWTradeNonceForAccessTokens: '24184092467936760',
    HatchLinkedStatusGetQuery: '28917918717862164',
  },
})
```

## Persistence (`MuseKeyStore`)

By default, `createMuseManager(sock)` uses an in-memory `MuseKeyStore` (`createMemoryMuseKeyStore()`). In production, pass a persistent `MuseKeyStore` backed by your own database so both `wasa-root-secret` and `canonical-token` survive restarts — especially important because the `server_cache` nonce used for `canonical-token` is single-use per device pairing.

Keys are namespaced by your account JID (`ownLid ?? ownPn`), with transparent read fallback to legacy `'default'` keys. **Encrypt stored records at rest** (e.g. envelope encryption / KMS) because `wasa-root-secret` and `canonical-token` grant full access to decrypt Muse messages and call Meta GraphQL endpoints.

## Limitations & Security

- **One socket per process:** Baileys does not yet expose a hook for unknown SyncD `SyncActionValue` fields, so `createBaileysMuseHost()` observes `proto.SyncActionData.decode` globally, gated by each host's active `resyncAppState()` window. Running multiple WhatsApp accounts in the same Node.js process can still race if two hosts call `resyncAppState()` concurrently; isolate accounts in separate processes.
- **One in-flight `ask()` per `botJid`:** Live protocol analysis confirmed `<meta target_id>` carries the `root_secret` stanza ID rather than the user's question ID, and `session_id` is thread-level. `ask()` and `askStream()` therefore serialize prompts per `botJid`.
- **Companion Web GraphQL mutation boundary:** All WWW GraphQL queries exposed by `baileys-muse` return HTTP 200 on `https://graph.whatsapp.com/graphql`. Server-side `Hatch*` mutations (such as `HatchGenAbraAccessTokenMutation` and `HatchSubscriptionGetMutation`) currently return `field_exception` (`1675030`) for Companion Web canonical tokens, so VM Control/Data Plane tunneling is not available on Companion Web sessions.
- **Reverse-engineered protocol & account risk:** Muse/Hatch is an undocumented Meta/WhatsApp protocol. Wire formats, protobuf fields, or GraphQL `doc_id`s may change without notice, and automated usage carries a risk of account restriction or ban. Use at your own risk.

## Examples & Development

Run the included examples against an existing Baileys auth directory:

```sh
MUSE_AUTH_DIR=./.auth npx tsx examples/basic-chat.ts "Hello! Reply in one short sentence."
MUSE_AUTH_DIR=./.auth npx tsx examples/media-select.ts "Generate a minimalist illustration of a cat"
MUSE_AUTH_DIR=./.auth npx tsx examples/listen-events.ts
```

Run typecheck, tests, and build (after running `pnpm build` from the monorepo root):

```sh
pnpm build
pnpm --filter baileys-muse typecheck
pnpm --filter baileys-muse test
pnpm --filter baileys-muse build
```

See [DESIGN.md](./DESIGN.md) for wire-format details, cryptography, verified protocol semantics, and known server-side boundaries.

## License

MIT
