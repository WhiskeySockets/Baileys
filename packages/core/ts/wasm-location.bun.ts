import type { WasmVariant } from "./wasm-runtime.js";
// `type: "file"` makes `bun build` copy the asset, or embed it with --compile
import nosimd from "./wasm/nosimd.wasm" with { type: "file" };
import simd from "./wasm/simd.wasm" with { type: "file" };

const wasmLocations: Record<WasmVariant, string> = { simd, nosimd };

// A bundle gets a path relative to itself. Only `require` knows where that is in every format:
// Bun replaces `__dirname`, and `import.meta.url` in CommonJS, with the path at build time.
export function resolveWasm(variant: WasmVariant): string {
	return require.resolve(wasmLocations[variant]);
}
