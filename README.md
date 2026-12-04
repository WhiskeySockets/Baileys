# Baileys monorepo

This repository hosts three npm packages developed together:

| Package | Path | Description |
|---|---|---|
| [`baileys`](./packages/baileys) | `packages/baileys/` | The TypeScript WhatsApp Web library. Published to npm as `baileys` (and mirrored as `@whiskeysockets/baileys`). |
| [`@whiskeysockets/baileys-core`](./packages/core) | `packages/core/` | The Rust → WebAssembly core used by `baileys`: binary protocol, Noise, Signal, app-state and message secret crypto. Published to npm as `@whiskeysockets/baileys-core`. |
| [`libsignal`](./packages/libsignal) | `packages/libsignal/` | Signal sessions and sender keys over a small store interface, built on the core. Successor of libsignal-node 6.x; keeps its session storage format. Published to npm as `libsignal`. |

If you want to **use Baileys**, install it from npm — see [`packages/baileys/README.md`](./packages/baileys/README.md). You don't need to clone this repo.

If you want to **contribute**, read [`AGENTS.md`](./AGENTS.md). It covers setup, code style, commits, what not to touch, and how the bridge's prebuilt artifact is fetched at install time so contributors don't need a Rust toolchain.

## Quick start (contributors)

```bash
corepack enable
pnpm install                    # postinstall fetches the pinned prebuilt core from npm
pnpm build                      # builds libsignal, then the baileys library
pnpm test                       # 403 unit + integration tests
pnpm lint                       # tsc + eslint
```

To work on the Rust crate (needs `cargo`, `wasm-pack`, `wasm-opt`, `bun`):

```bash
BAILEYS_CORE_SKIP_PREBUILT=1 pnpm install
pnpm build:core
```

## Releasing

- **baileys** — tag `v<version>` (the `publish-release` workflow runs `npm publish` from `packages/baileys/`).
- **@whiskeysockets/baileys-core** — tag `baileys-core@<version>` (the `core-release` workflow rebuilds the WASM, publishes to npm with provenance, and opens a PR refreshing `dist.sha256`). Release the core before a baileys version that needs it.
- **libsignal**: tag `libsignal@<version>` (the `libsignal-release` workflow tests and publishes `packages/libsignal/` with provenance). Release it after the core it depends on and before a baileys version that needs it.

## Layout

```
packages/
  baileys/                  # the npm `baileys` library (src/, WAProto/, Example/, …)
  core/                     # @whiskeysockets/baileys-core: the Rust crate + TS loader for its WASM
  libsignal/                # libsignal: Signal sessions and sender keys on the core
proto-extract/              # standalone tool that refreshes WAProto from web.whatsapp.com
docs/                       # design notes & investigation write-ups
.github/workflows/          # CI: build, test, e2e, lint, core-build, core-release, …
```
