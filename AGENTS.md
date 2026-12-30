# AGENTS.md

Guide for AI coding agents (Claude Code, Cursor, Aider, Codex, Copilot Workspace, etc.) contributing to Baileys. Human contributors should also read this — there's nothing AI-specific in the conventions, only in the disclosure rules at the end.

If you are an AI agent driving this repo, read this file first, then `CODE_OF_CONDUCT.md` (specifically the AI policy section), then `SECURITY.md`.

## What Baileys is

A TypeScript WebSocket client for the WhatsApp Web protocol. No browser, no Selenium — it speaks the binary Noise/protobuf protocol directly. Used by thousands of downstream projects, so changes to public APIs and wire-level handling have wide blast radius.

The library is **dual-use**: legitimate automation, bots, and integrations on one side; spam, stalkerware, and ToS-breaking automation on the other. We do not accept contributions whose primary purpose is to enable abuse (mass messaging, evasion of WhatsApp's anti-spam, scraping users without consent). See `CODE_OF_CONDUCT.md`.

## Repository layout

This is a pnpm monorepo with five published packages:

```text
packages/
  baileys/                         The npm `baileys` library
    src/
      Socket/                      High-level socket — chats, groups, messages send/recv, newsletter, USync
      Signal/                      Signal Protocol session/sender-key wrapping over the core (WASM)
      Utils/                       Decoding, media, auth state, retry, app-state sync, generics
      Types/                       Public TypeScript types — touching these is a public-API change
      WABinary/                    Binary node encoding/decoding
      WAUSync/                     USync query protocols
      Defaults/                    Constants (WA Web version, baileys version, default config)
      __tests__/                   Jest unit + integration tests; e2e tests live in __tests__/e2e
    WAProto/                       Compatibility entry point for legacy protobuf imports
    Example/                       Reference implementation in example.ts
    scripts/                       Per-package automation (version bumps, etc.)
  core/                            The npm `baileys-core` package (Rust → WASM),
                                   formerly published by its author as `whatsapp-rust-bridge`
    src/                           Rust crate
    ts/                            TypeScript wrapper that boots WASM (SIMD probe + fallback)
    scripts/                       build-wasm.mjs, fetch-prebuilt.mjs (postinstall)
    test/                          Jest-driven crate tests
    benches/                       Mitata benchmarks
  proto/                           The npm `protococktail` package: WAProto.proto, generated
                                   bindings, revision metadata, extraction scripts
  libsignal/                       The npm `libsignal` package: Signal sessions and sender keys
                                   over a store interface, built on the core (successor of
                                   libsignal-node 6.x, same session storage format)
  voip/                            The npm `baileys-voip` package: voice and video calls on
                                   whatsapp-rust's calling stack compiled to WebAssembly
docs/                              Mintlify site for baileys.wiki (English and Brazilian Portuguese)
  docs.json                        Site configuration and navigation
  pt-BR/                           Brazilian Portuguese page mirrors
  api-reference/                   Generated API reference
  voip-reference/                  Generated baileys-voip reference
  core-reference/                  Generated baileys-core reference
  libsignal-reference/             Generated libsignal reference
.github/workflows/                 CI — lint, test, e2e, build, core-build, core-release, release
```

The protobuf bindings live in `packages/proto` (npm `protococktail`, versioned `<major>.<WA Web revision>.<patch>`). `packages/proto/index.js` and `index.d.ts` are generated; regenerate with `pnpm --filter protococktail generate` rather than editing by hand. See `packages/proto/README.md` for updating to a new revision and the release gate.

protococktail versioning rules. Baileys depends on it with a caret range (`^<major>`), so every protococktail release reaches existing Baileys users without a Baileys release:

- **The major goes up only when the Baileys type check fails against a new schema.** That means WhatsApp removed, renamed or rewrote something Baileys uses, and the revision is `<major + 1>.<revision>.0` (`packages/proto/scripts/bump-major.mjs`). Adapt Baileys in the same PR and move it to `^<major + 1>`. Additions never raise the major, so Baileys must not keep its own copy of a WhatsApp enum that has to list every value. A failing build or test alone does not raise it either; fix Baileys in the update PR. Never publish a schema that breaks Baileys on the current major. Field renames count: protobufjs encodes and decodes by field name, so a rename silently drops the field at runtime.
- **The update PR has to pass CI before it is done.** `update-proto.yml` opens it with `PERSONAL_TOKEN` so the full CI runs. Nothing merges on its own: a maintainer reviews and merges it once CI passes. If CI fails, fix Baileys in the same PR, by hand.
- **Publish only from `master`, after the update PR is merged.** The merge is the approval: `tag-proto.yml` tags `protococktail@<version>` on the merge commit when `packages/proto/package.json` changes. Never publish from a PR branch or dispatch `proto-release.yml` from one. The version on npm has to be the one in `master`'s `packages/proto`, because that is what every Baileys PR builds and tests against.
- **Within a major, nothing is dropped.** Types missing from a new revision keep their last known definition; a major removes them. Before decoding a removed type by hand in Baileys, check whether WhatsApp Web still handles it at all.

### Documentation (`docs/`)

The source for [baileys.wiki](https://baileys.wiki/) is the Mintlify project under `docs/` in this repository. Put docs updates in the same Baileys PR as the behavior they describe. Use the separate `WhiskeySockets/docs` and `WhiskeySockets/baileys.wiki-site` repositories only as historical references.

Read [docs/AGENTS.md](docs/AGENTS.md) before editing site content. It covers English and Brazilian Portuguese parity, how to check the site from `docs/`, and how to regenerate the API reference from this workspace.

### The core (`packages/core`) in dev

The Rust crate compiles separate SIMD and non-SIMD WebAssembly files under `dist/wasm/`. Small Node-only ESM (`dist/index.js`) and CommonJS (`dist/index.cjs`) entry points load only the supported variant from disk. Most contributors **do not** need the Rust toolchain — `pnpm install` runs `packages/core/scripts/fetch-prebuilt.mjs` as a postinstall and pulls the prebuilt tarball straight from npm (verifying SHA-256 against `dist.sha256`).

If you are working on the Rust crate:

```bash
# Skip the prebuilt fetch and use your local build instead.
BAILEYS_CORE_SKIP_PREBUILT=1 pnpm install
pnpm --filter baileys-core build   # needs cargo, wasm-pack, and wasm-opt

# Rust unit tests run in Node through wasm-pack, not native cargo test.
# `pnpm --filter baileys-core test` skips them without wasm-pack.
# CI calls test:rust directly and requires the toolchain.
pnpm --filter baileys-core test:rust
```

A new core release goes out by tagging `baileys-core@<version>` — the `core-release.yml` workflow builds, publishes to npm, and opens a follow-up PR refreshing `dist.sha256`.

> **Path convention in this document**: unless otherwise prefixed, paths like `src/Utils/foo.ts`, `WAProto/`, `Example/`, and `__tests__/` refer to files inside `packages/baileys/`. References to the core always use the full `packages/core/` prefix.

## Setup

This repo uses **pnpm 10** (pinned via `packageManager` in `package.json`). Corepack will pick the right version; you can also install pnpm globally.

```bash
corepack enable
pnpm install
```

Node ≥ 20 (enforced by `engines` and `preinstall`).

## Daily commands

| Task | Command |
|---|---|
| Install | `pnpm install` |
| Build (lib + types) | `pnpm build` |
| Type-check + lint | `pnpm lint` |
| Auto-fix lint + format | `pnpm lint:fix` |
| Format only | `pnpm format` |
| Unit + integration tests | `pnpm test` |
| End-to-end tests | `pnpm test:e2e` (requires the bartender mock server, see below) |
| Interop tests with whatsmeow | `pnpm --filter baileys test:interop` (requires Go) |
| Run the example | `pnpm example` |
| Benchmarks | `pnpm --filter baileys bench --base <other checkout>/packages/baileys` (see [the guide](packages/baileys/benchmarks/README.md)) |
| Regenerate protobufs | `pnpm --filter protococktail generate` |
| Validate the docs site | `cd docs && mint validate` |
| Check docs links | `cd docs && mint broken-links` |
| Audit deps | `pnpm audit` |

`pnpm lint` runs `tsc` first, then ESLint. A green lint means no type errors.

The tests of the store with whatsmeow's tables also run on Postgres when `TEST_POSTGRES` has the URL of a server. They make a database for each test and drop it afterwards, so the user in the URL has to be allowed to do that. Run them there after a change to `packages/baileys/src/Utils/auth-store/`. The **Run Tests** workflow has a server too.

Public functions, options and types need a doc comment: it is what editors and the API reference show. `pnpm --filter baileys docs:coverage` counts the ones without, and CI fails when there is one, or when a comment starts with a lowercase word. The fields of inline object types count too. A new socket method also goes into its `WASocket*` type in `packages/baileys/src/Types/WASocket/`; a type test fails until it does. Socket methods, socket options, events and message options also need a mention in a guide, in English and pt-BR: `pnpm --filter baileys docs:guides` lists what is missing.

## Code style

- **TypeScript strict** — `strict`, `strictNullChecks`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` are all on. Don't disable them locally.
- **Tabs** for indentation, single quotes, no semicolons (Prettier-enforced).
- **No `any` in new code.** Existing `any`s in tests are tolerated as warnings, not invitations.
- **No comments that restate the code.** Comment the *why* — protocol quirks, WhatsApp-side behavior, non-obvious workarounds. Don't comment-narrate "// loop over messages".
- **No emojis in code or commit messages** unless the user explicitly asks.
- **Named exports** preferred. Default exports only where they already exist (e.g., `makeWASocket`).
- **Errors**: throw `Boom` (`@hapi/boom`) for protocol/HTTP-style errors so downstream code can branch on `.output.statusCode`. Plain `Error` for everything else.
- **Logging**: every code path that crosses an async boundary should accept a `logger: ILogger` (pino-compatible). Don't `console.log`.

## Idiomatic patterns

These are the patterns the existing code uses. Match them. New code that does the same thing differently will get review comments asking you to align.

### Errors — Boom with statusCode

```ts
import { Boom } from '@hapi/boom'

if (!sock.user) {
  throw new Boom('Not authenticated', { statusCode: 401 })
}

if (!isJidUser(jid)) {
  throw new Boom(`Invalid jid: ${jid}`, { statusCode: 400 })
}
```

Downstream code branches on `error.output.statusCode` to retry, log out, or surface to the user. Plain `throw new Error(...)` loses that signal. Reserve plain `Error` for genuinely internal invariants where no caller is expected to recover.

### Logging — structured, never positional

```ts
// good: object first, message last; reads cleanly in JSON logs
logger.warn({ msgId: attrs.id, from: attrs.from }, 'error 463: account restricted')
logger.debug({ messageKey }, 'already requested resend')
logger.error({ err: error, opName }, 'failed to parse mex notification JSON')

// bad: string interpolation, untyped fields
logger.warn(`error 463 from ${attrs.from}`)
console.log('failed:', error)
```

Pino convention: errors go under `err`, not `error` or `e`. The structured object is the *first* argument so log processors can index it.

### JIDs — always go through the helpers

```ts
import { jidDecode, jidNormalizedUser, areJidsSameUser, isJidUser } from '../WABinary'

const decoded = jidDecode(rawJid)            // { user, server, device?, agent? } | undefined
const normalized = jidNormalizedUser(rawJid) // strips device/agent, lowercases
const same = areJidsSameUser(a, b)           // compare user portions only
```

Never split a JID with `.split('@')` or compare with `===`. JIDs carry device suffixes (`:0`, `:42`), agent fields, and LID/PN duality — string ops will silently miss matches and you'll ship a bug that only fires on multi-device accounts.

### Binary nodes — typed accessors

```ts
import { getBinaryNodeChild, getBinaryNodeChildren, getBinaryNodeChildString } from '../WABinary'

const groupsNode = getBinaryNodeChild(result, 'groups')
if (!groupsNode) {
  throw new Boom('missing <groups> in iq response', { statusCode: 502 })
}

const groups = getBinaryNodeChildren(groupsNode, 'group') // BinaryNode[]
const text = getBinaryNodeChildString(node, 'body')        // string | undefined
const { attrs } = node                                     // typed Record<string, string>
```

Don't reach into `node.content` as an array directly — types are loose and the shape varies by stanza. The accessors handle the missing/single/array cases.

### Sending IQs — `query` with timeouts

```ts
const result = await sock.query({
  tag: 'iq',
  attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:profile:picture' },
  content: [{ tag: 'picture', attrs: { type: 'image', query: 'url' } }]
}, /* timeoutMs */ 15_000)
```

`query` auto-generates the stanza id, attaches a one-shot listener, and rejects on timeout. Don't write your own `sock.ws.send` + manual listener — you'll leak listeners on errors.

### Listening for incoming stanzas — `CB:` prefix

```ts
sock.ws.on('CB:ib,,dirty', async (node: BinaryNode) => {
  const { attrs } = getBinaryNodeChild(node, 'dirty')!
  // ...
})

sock.ws.on('CB:notification,type:server_sync', handler)
```

The `CB:tag,attr:value` syntax routes by tag + attribute filter inside the websocket. This is how `messages-recv`, `chats`, `groups` listen — don't filter manually inside a generic `'message'` handler.

### Public events — `ev.on`, never call twice

```ts
sock.ev.on('messages.upsert', ({ messages, type }) => { ... })
sock.ev.on('connection.update', ({ connection, lastDisconnect }) => { ... })
sock.ev.on('creds.update', saveCreds)
```

`saveCreds` (or any handler) must be deduped — registering twice means writing twice. The harness in `__tests__/e2e/helpers/test-client.ts` shows the cleanup pattern (`ev.off` in teardown).

### Async cleanup — bracket pattern

When you allocate a resource (timer, listener, ws subscription) inside a Promise, clean it up in *both* paths:

```ts
return new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => {
    cleanup()
    reject(new Boom('timed out', { statusCode: 408 }))
  }, timeoutMs)

  const cleanup = () => {
    clearTimeout(timer)
    sock.ev.off('event.name', handler)
  }

  const handler = (data: T) => {
    if (matches(data)) {
      cleanup()
      resolve(data)
    }
  }

  sock.ev.on('event.name', handler)
})
```

Half-cleanups are how this codebase grew its memory leaks. The bracket pattern (allocate → cleanup defined → both paths call it) is the fix.

### Imports — `verbatimModuleSyntax`

```ts
import type { WAMessage, WAUrlInfo } from '../Types'
import { Boom } from '@hapi/boom'
import { type BinaryNode, getBinaryNodeChild } from '../WABinary'
```

Type-only imports must be marked `import type` or inline-prefixed `type` — TS strict-mode `verbatimModuleSyntax` will fail the build otherwise. Don't merge a value import with a type import unless you actually use both at runtime.

### Optional chains over null guards

```ts
// good
const text = msg.message?.extendedTextMessage?.text ?? msg.message?.conversation
if (!sent?.key.id) return

// bad — proliferates `if (x && x.y && x.y.z)` ladders
if (msg.message && msg.message.extendedTextMessage) { ... }
```

`noUncheckedIndexedAccess` is on, so array/record indexing returns `T | undefined`. Don't paper over it with `!` unless you have an invariant the type system can't see — and if you do, leave a one-line comment explaining the invariant.

### Tests — colocate, name by behavior

```ts
// src/__tests__/Utils/decode-wa-message.test.ts
describe('SERVER_ERROR_CODES', () => {
  it('MessageAccountRestriction is 463', () => {
    expect(SERVER_ERROR_CODES.MessageAccountRestriction).toBe('463')
  })
})
```

Test files mirror the source path: `src/Foo/bar.ts` → `src/__tests__/Foo/bar.test.ts`. `describe` names the unit, `it` names the behavior in plain English. Avoid `it('works')`.

## Public API discipline

`src/Types/**` and the top-level `src/index.ts` re-exports define the public surface. Treat changes there as breaking unless you can prove additive-only.

For wire-level changes (`Socket/messages-recv.ts`, `Utils/decode-wa-message.ts`, `WABinary/`, etc.) — describe the WhatsApp-side trigger in the PR. Reviewers can't always reproduce protocol behavior, so the description does the heavy lifting.

## Commits and PRs

Conventional commits, scoped where useful:

```
feat(socket): add support for reachout limits XWAs
fix(retry): process <keys> bundle and embed SKDM on resend
chore(deps): bump ajv from 6.12.6 to 6.15.0
test(e2e): test harness + signal/prekey fixes
```

PR titles follow the same convention. Squash-merge is the default.

Before opening a PR:
1. `pnpm lint` — must be 0 errors.
2. `pnpm test` — must be all green. If you can't run e2e locally, say so in the PR description.
3. Don't commit `baileys_auth_info/`, `.env`, `mitm_*.db`, `.superset/`, or any session state. Git is configured to ignore the obvious ones; double-check.
4. Don't commit a regenerated lockfile from a different package manager. The repo uses `pnpm-lock.yaml`; if you see a `yarn.lock` or `package-lock.json` show up in your diff, you used the wrong tool — install pnpm via Corepack.

## What not to touch without coordination

- **`libsignal` cryptographic flows** — session state, prekeys, sender-key derivation. Subtle bugs here are silent and brick downstream sessions.
- **`Defaults/baileys-version.json`** — bumped by the `update-version` workflow. Manual edits race with automation.
- **`packages/proto` generated files** — regenerate, don't hand-edit.
- **`.github/workflows/`** — CI changes are reviewed separately; bundle them in their own PR when possible.
- **`package.json` `pnpm.overrides`** — these patch known security advisories. Removing entries reintroduces CVEs; check `pnpm audit` before pruning.

## Testing expectations

- New public API → unit test in `src/__tests__/`.
- New protocol path or stanza handler → integration test mocking the binary node, *not* an e2e test (e2e is expensive and flaky in agent loops).
- New crypto/auth flow → e2e against bartender if feasible, otherwise a deterministic fixture-based unit test.

Tests are colocated by area: `src/__tests__/Socket/`, `src/__tests__/Utils/`, `src/__tests__/binary/`. Match the existing layout.

## Benchmarks

The **Benchmarks** workflow merges every pull request into the newest base and compares it with that base on Node and Bun: instructions, allocated memory, SQL and store calls, time, memory with many connections and package size. A comment on the pull request lists every change beyond the noise, better or worse. A worse result never fails the pull request. [packages/baileys/benchmarks/README.md](packages/baileys/benchmarks/README.md) explains how to read the result and how to run the benchmarks. If yours is worse on purpose, say why in the PR description.

## Security-sensitive changes

If your change touches:
- Auth state read/write, key storage, prekey/session lifecycle
- Message decryption / signature verification
- Any path that handles user PII (phone numbers, JIDs, message content) in logs or errors

…flag it explicitly in the PR description. See `SECURITY.md` for disclosure of vulnerabilities (do not file them as public issues).

## AI agent etiquette

Beyond the AI policy in `CODE_OF_CONDUCT.md`:

- **Read before you write.** This codebase has subtle protocol invariants. A grep-and-replace agent will make a mess of `Socket/messages-recv.ts`. Read the surrounding handler before editing.
- **Don't invent WhatsApp protocol details.** If you're not sure how a stanza is structured, find a real example in the tests or in `Utils/decode-wa-message.ts`. Hallucinated XML attributes get merged and then break in production.
- **Stay in scope.** A bug fix doesn't need a refactor pass. A type tweak doesn't need a comment cleanup PR.
- **Don't paste auth state into AI tools.** `baileys_auth_info/` contains long-lived Signal keys. Treat it like an SSH private key.
- **Disclose AI authorship in PRs.** A one-line "drafted with [tool], reviewed by [human]" is enough. See `CODE_OF_CONDUCT.md` § AI Policy for the full rule.

## Where to ask

- Discord: https://discord.gg/WeJM5FP9GG
- Wiki: https://baileys.wiki
- Security: see `SECURITY.md`

If you're an agent and you're stuck on something this file doesn't cover, fall back to reading the relevant `src/` directory and the matching tests — they're the source of truth.
