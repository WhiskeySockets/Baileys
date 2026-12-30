/** Import this before the core: it has to see the instance being created. */
type Exports = { memory: WebAssembly.Memory; __wbindgen_add_to_stack_pointer: (bytes: number) => number };

const { Instance } = WebAssembly;
let exports: Exports | undefined;
WebAssembly.Instance = class extends Instance {
  constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
    super(module, imports);
    // ES imports run before a test file requires the CommonJS copy, so the first one is theirs.
    exports ??= this.exports as unknown as Exports;
  }
};

/** Where the stack of the first instance ends. It only moves between calls when one of them leaked. */
export const wasmStack = (): number => exports!.__wbindgen_add_to_stack_pointer(0);

/** Look for a synthetic fixture after a synchronous return, before another call reuses the heap. */
export const wasmContains = (needle: Buffer): boolean => Buffer.from(exports!.memory.buffer).includes(needle);

/** It only grows, so a call that keeps memory shows after enough rounds. */
export const wasmMemory = (): number => exports!.memory.buffer.byteLength;
