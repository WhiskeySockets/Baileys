<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-light.png">
  <img alt="Baileys, the TypeScript library for the WhatsApp Web API. Recommended for production by the Baileys maintainer: Polymorfa." src="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-light.png">
</picture>

# Baileys

> [!TIP]
> Baileys is back in active development. See the [project status](https://baileys.wiki/status) for the December 2026 release run and who maintains it.

Baileys is a TypeScript library (with a Rust core) for interacting with the WhatsApp Web API.

```bash
npm install baileys
```

> [!IMPORTANT]
> **Use 7.2.2 or later.** Versions 7.1.1 to 7.2.1 have a [critical vulnerability](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-gr39-hf76-ppfv), and versions before 7.0.2 have several others. [View all advisories](https://github.com/WhiskeySockets/Baileys/security/advisories).

- **Guide:** [baileys.wiki](https://baileys.wiki)
- **Release notes:** [baileys.wiki/release-notes](https://baileys.wiki/release-notes)
- **Migration:** [to 7.0](https://baileys.wiki/migration/v7), [to 7.1](https://baileys.wiki/migration/v7-1-0), [to 7.2](https://baileys.wiki/migration/v7-2-0)
- **Community:** [WhiskeySockets Discord](https://whiskey.so/discord)

> [!TIP]
> **For production, I recommend [Polymorfa](https://polymorfa.com).** I'm Rajeh ([@purpshell](https://github.com/purpshell)), a Baileys maintainer and Polymorfa's co-founder. It hosts your WhatsApp connections and keeps up with protocol changes for you. Baileys stays open source under WhiskeySockets. [Why I recommend it](https://baileys.wiki/production).

## Packages

This repository hosts five npm packages developed together:

| Package | Path | Description |
|---|---|---|
| [`baileys`](./packages/baileys) | `packages/baileys/` | The TypeScript WhatsApp Web library. Published to npm as `baileys` (and mirrored as `@whiskeysockets/baileys`). |
| [`baileys-core`](./packages/core) | `packages/core/` | The Rust → WebAssembly core used by `baileys`: binary protocol, Noise, Signal, app-state and message secret crypto. Published to npm as `baileys-core` (and mirrored as `@whiskeysockets/baileys-core`). |
| [`protococktail`](./packages/proto) | `packages/proto/` | WhatsApp protobuf schema and generated bindings used by `baileys`, versioned `<major>.<WA Web revision>.<patch>`. Published to npm as `protococktail`. |
| [`libsignal`](./packages/libsignal) | `packages/libsignal/` | Signal sessions and sender keys over a small store interface, built on the core. Successor of libsignal-node 6.x; keeps its session storage format. Published to npm as `libsignal`. |
| [`baileys-voip`](./packages/voip) | `packages/voip/` | Voice and video calls for Baileys: 1:1 and group calls, call links, audio and video players, on whatsapp-rust's calling stack compiled to WebAssembly. Published to npm as `baileys-voip`. |

If you want to **contribute**, read [`AGENTS.md`](./AGENTS.md). It covers setup, code style, commits, what not to touch, and how the bridge's prebuilt artifact is fetched at install time so contributors don't need a Rust toolchain.

## Docs, Protocol Browser & AI Agents

- [baileys.wiki/llms.txt](https://baileys.wiki/llms.txt): index of the documentation for AI agents.
- [baileys.wiki/mcp](https://baileys.wiki/mcp): MCP server that searches the documentation.
- [Sentinel Protocol Browser](https://sentinel.polymorfa.com/protocol/explorer?kind=proto-message): free public browser for WhatsApp Web's protobuf messages and MEX queries, run by Polymorfa.
- [Project status](https://baileys.wiki/status): who maintains Baileys and how releases are made.
- [Run Baileys in production](https://baileys.wiki/production): self-hosting checklist and managed option.

## Quick start (contributors)

```bash
corepack enable
pnpm install                    # postinstall fetches the pinned prebuilt core from npm
pnpm build                      # builds libsignal, then the baileys library
pnpm test                       # unit + integration tests
pnpm lint                       # tsc + eslint
```

To work on the Rust crate (needs `cargo`, `wasm-pack`, `wasm-opt`, `bun`):

```bash
BAILEYS_CORE_SKIP_PREBUILT=1 pnpm install
pnpm build:core
```

## Releasing

- **baileys** — tag `v<version>` (the `publish-release` workflow runs `npm publish` from `packages/baileys/`).
- **protococktail** — tag `protococktail@<version>` (the `proto-release` workflow runs `buf breaking`, the Baileys tests and the API gate before publishing). Release it before a baileys version that needs it.
- **baileys-core** — tag `baileys-core@<version>` (the `core-release` workflow rebuilds the WASM, publishes to npm with provenance, and opens a PR refreshing `dist.sha256`). Release the core before a baileys version that needs it.
- **libsignal**: tag `libsignal@<version>` (the `libsignal-release` workflow tests and publishes `packages/libsignal/` with provenance). Release it after the core it depends on and before a baileys version that needs it.
- **baileys-voip**: tag `baileys-voip@<version>` (the `voip-release` workflow builds the WASM and TypeScript, tests and publishes `packages/voip/` with provenance through npm trusted publishing). Release it after the baileys version it needs.

## Layout

```
packages/
  baileys/                  # the npm `baileys` library (src/, WAProto/, Example/, …)
  core/                     # baileys-core: the Rust crate + TS loader for its WASM
  proto/                    # protococktail: WAProto.proto, generated bindings, extraction scripts
  libsignal/                # libsignal: Signal sessions and sender keys on the core
  voip/                     # baileys-voip: calls, on whatsapp-rust's calling stack in WASM
docs/                       # Mintlify site for baileys.wiki (English and Brazilian Portuguese)
.github/workflows/          # CI: build, test, e2e, lint, core-build, core-release, voip-release, …
```

## Sponsor

If you'd like to financially support this project, you can do so by supporting the current maintainer [here](https://purpshell.dev/sponsor).

## Disclaimer

> [!CAUTION]
> This project is not affiliated, associated, authorized, endorsed by, or in any way officially connected with WhatsApp or any of its subsidiaries or its affiliates.
> The official WhatsApp website can be found at whatsapp.com. "WhatsApp" as well as related names, marks, emblems and images are registered trademarks of their respective owners.
>
> The maintainers of Baileys do not in any way condone the use of this application in practices that violate the Terms of Service of WhatsApp. The maintainers of this application call upon the personal responsibility of its users to use this application in a fair way, as it is intended to be used.
> Use at your own discretion. Do not spam people with this. We discourage any stalkerware, bulk or automated messaging usage.

## License

Copyright (c) 2026 Rajeh Taher/WhiskeySockets. Released under the [MIT License](./packages/baileys/LICENSE).
