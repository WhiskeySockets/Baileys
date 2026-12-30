import type { WasmVariant } from "./wasm-runtime.js";

const wasmLocations: Record<WasmVariant, URL> = {
	simd: new URL("./wasm/simd.wasm", import.meta.url),
	nosimd: new URL("./wasm/nosimd.wasm", import.meta.url),
};

export function resolveWasm(variant: WasmVariant): URL {
	return wasmLocations[variant];
}
