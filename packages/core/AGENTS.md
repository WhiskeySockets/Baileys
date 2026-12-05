# Baileys core agent guide

Read the [root agent guide](../../AGENTS.md) for workspace setup, pnpm commands and release conventions. This package is `@whiskeysockets/baileys-core`, the Rust/WASM bridge used by `packages/baileys` and `packages/libsignal`. The published protobuf bindings live in `packages/proto`. Public Mintlify documentation lives in `docs/` at the repository root.

## Where to work

- `src/lib.rs` declares the Rust modules. `src/binary.rs` contains binary-node encoding and decoding. Signal snapshot and storage code live in `src/snapshot_api.rs`, `src/snapshot_store.rs` and `src/storage_adapter.rs`.
- `ts/index.ts`, `ts/index.cjs.ts` and `ts/wasm-runtime.ts` initialize WASM for Node and expose the bindings. The packaged entries load either the SIMD or non-SIMD asset from `dist/wasm/`.
- `scripts/build-wasm.mjs` and `scripts/build-ts.mjs` handle packaging. Build the WASM and generated bindings before bundling TypeScript.
- `test/` contains Jest coverage and `benches/` contains Mitata benchmarks.

## Build and test

The root `pnpm install` fetches the published, checksum-verified core when a pin is available. For changes to core source, set `BAILEYS_CORE_SKIP_PREBUILT=1` during installation and build the package from the workspace root. This needs Cargo, wasm-pack and wasm-opt.

```bash
BAILEYS_CORE_SKIP_PREBUILT=1 pnpm install
pnpm --filter @whiskeysockets/baileys-core build
pnpm --filter @whiskeysockets/baileys-core test
```

The package's test command runs Rust tests when wasm-pack is available. For the same explicit Rust test invocation used by CI, run `pnpm --filter @whiskeysockets/baileys-core test:rust`. Run `pnpm --filter @whiskeysockets/baileys-core bench` for changes to hot paths.

## Binding contracts

- Keep the owned buffer and borrowed node views together. `InternalBinaryNode` carries the buffer used by decoded node views. Preserve its lifetime and ownership guarantees when editing `src/binary.rs`.
- Preserve the binary node content contract. Cover strings, byte arrays, child nodes and malformed payloads with encode/decode round trips.
- Use snake_case for Rust and camelCase for JS exports. Check that `#[wasm_bindgen(js_name = ...)]` and `typescript_custom_section` declarations match the runtime binding.
- Coordinate changes to persisted sessions, prekeys or sender keys under the root guide. Test the consuming `libsignal` and `baileys` paths when changing their core bindings.
