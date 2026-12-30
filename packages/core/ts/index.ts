import { resolveWasm } from "./wasm-location.js";
import { initializeWasm } from "./wasm-runtime.js";

export const __wasmSimdActive: boolean = initializeWasm(resolveWasm);
export * from "../pkg/baileys_core.js";
// These replace the bindings of the same name.
export { GroupCipher, GroupSessionBuilder } from "./sender-keys.js";
export {
	advanceSession,
	decryptPreKeyWithSnapshot,
	decryptWhisperWithSnapshot,
	encryptWithSnapshot,
	processBundleWithSnapshot,
} from "./snapshot-operations.js";
