import { isAbsolute } from "node:path";
import { initializeWasm, type WasmVariant } from "./wasm-runtime.js";
// `type: "file"` makes `bun build` copy the asset, or embed it with --compile
import nosimd from "./wasm/nosimd.wasm" with { type: "file" };
import simd from "./wasm/simd.wasm" with { type: "file" };

const wasmLocations: Record<WasmVariant, string> = { simd, nosimd };

function resolveWasm(variant: WasmVariant): string | URL {
	const location = wasmLocations[variant];
	// a bundle gets a path relative to itself; plain Bun and --compile get an absolute one
	return isAbsolute(location) ? location : new URL(location, import.meta.url);
}

export const __wasmSimdActive: boolean = initializeWasm(resolveWasm);
export * from "../pkg/baileys_core.js";
