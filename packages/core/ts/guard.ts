import { wasmExports } from "./wasm-runtime.js";

const moveStack = (bytes: number) =>
	wasmExports().__wbindgen_add_to_stack_pointer(bytes);

/**
 * Runs one synchronous call into WASM. A Rust panic is a trap, and a trap skips
 * the code that gives stack space back. That space is restored here, so the
 * next call, for any session, starts with the stack this one had.
 */
export const guarded = <T>(call: () => T): T => {
	const stack = moveStack(0);
	try {
		return call();
	} catch (error) {
		moveStack(stack - moveStack(0));
		if (!(error instanceof WebAssembly.RuntimeError)) throw error;
		throw new Error(`the core failed: ${error.message}`, { cause: error });
	}
};
