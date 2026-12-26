import { resolve } from "node:path";
import { initializeWasm, type WasmVariant } from "./wasm-runtime.js";

const wasmLocations: Record<WasmVariant, string> = {
	simd: resolve(__dirname, "wasm/simd.wasm"),
	nosimd: resolve(__dirname, "wasm/nosimd.wasm"),
};

function resolveWasm(variant: WasmVariant): string {
	return wasmLocations[variant];
}

export const __wasmSimdActive: boolean = initializeWasm(resolveWasm);
export * from "../pkg/baileys_core.js";
// These replace the bindings of the same name.
export { GroupCipher, GroupSessionBuilder } from "./sender-keys.js";
export {
	advanceSessionChain,
	decryptPreKeyWithSnapshot,
	decryptWhisperWithSnapshot,
	encryptWithSnapshot,
	processBundleWithSnapshot,
	receiveSessionRatchet,
} from "./snapshot-operations.js";
