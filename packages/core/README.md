# baileys-core

The Rust and WebAssembly core of [`baileys`](../baileys): binary protocol, Noise, Signal, app state and message secret crypto. It is built on [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust).

This package started as `whatsapp-rust-bridge` by João Lucas. It is now developed and published from the Baileys monorepo as `baileys-core`. Each release also goes out as `@whiskeysockets/baileys-core` with the same contents, so existing installs keep getting updates. `THIRD_PARTY_LICENSES.md` in the published package lists the licenses of the Rust crates compiled into the WASM.

This package is developed inside the [Baileys monorepo](https://github.com/WhiskeySockets/Baileys) under `packages/core/` and published independently to npm.

## Features

| Feature                        | Status |
| ------------------------------ | ------ |
| Binary Protocol                | ✅     |
| Libsignal                      | ✅     |
| App State Sync                 | ✅     |
| Audio (waveform, duration)     | ✅     |
| Image (thumbnails, conversion) | ✅     |
| Sticker Metadata               | ✅     |

## Install

```bash
npm install baileys-core
# or
pnpm add baileys-core
```

The published package ships Node.js ESM (`dist/index.js`) and CommonJS (`dist/index.cjs`) entry points plus separate SIMD and non-SIMD modules under `dist/wasm/`. Runtime probes SIMD support and reads only the selected module. Keep the complete installed package when deploying; copying an entry-point file without its adjacent `wasm/` directory is not supported. On Bun, `dist/index.bun.js` imports the modules as file assets, so `bun build` copies them next to a bundle and `--compile` embeds them. There are no native dependencies.

To force the non-SIMD variant:

```bash
BAILEYS_CORE_FORCE_NOSIMD=1 node ./your-app.js
```

`WHATSAPP_RUST_BRIDGE_FORCE_NOSIMD=1` still works but logs a deprecation warning.

## Baileys integration

- [#1698](https://github.com/WhiskeySockets/Baileys/pull/1698) — Binary Protocol
- [#2067](https://github.com/WhiskeySockets/Baileys/pull/2067) — Libsignal

## Contributing

See the package-level [`AGENTS.md`](./AGENTS.md) for Rust crate conventions and the monorepo-wide [`AGENTS.md`](../../AGENTS.md) for setup, lint/test/release flow, and how the prebuilt-tarball postinstall works.
