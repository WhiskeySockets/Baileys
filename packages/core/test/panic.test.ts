import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { createRequire } from "node:module";
import { wasmStack } from "./helpers/wasm_stack.js";
import * as core from "../dist/index.js";
import type { SignalSnapshot } from "../dist/index.js";

/**
 * Drawing the first random bytes panics when the platform has none to give,
 * which makes a real panic to test with. A second copy of the core prepares the
 * input, so the first one still has to draw them.
 */
const peer = createRequire(import.meta.url)("../dist/index.cjs") as typeof core;

afterEach(() => {
  jest.restoreAllMocks();
});

const noRandomness = () =>
  jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(() => {
    throw new Error("no entropy");
  });

const setUp = async () => {
  const [alice, bob] = [peer.generateIdentityKeyPair(), peer.generateIdentityKeyPair()];
  const signed = peer.generateSignedPreKey(bob, 7);
  const snapshot = (identity: typeof alice, rest: object) =>
    ({
      identity: { public: identity.pubKey, private: identity.privKey },
      registrationId: 1,
      preKeys: [],
      signedPreKeys: [],
      ...rest,
    }) as unknown as SignalSnapshot;
  const address = new peer.ProtocolAddress("bob", 1);
  const { changes } = await peer.processBundleWithSnapshot(snapshot(alice, {}), address, {
    registrationId: 1,
    identityKey: bob.pubKey,
    signedPreKey: { keyId: 7, publicKey: signed.keyPair.pubKey, signature: signed.signature },
  } as never);
  const session = changes.session as Uint8Array;
  const { ciphertext } = await peer.encryptWithSnapshot(snapshot(alice, { session }), address, new Uint8Array([1]));
  const pair = { public: signed.keyPair.pubKey, private: signed.keyPair.privKey };
  return { bob, ciphertext, pair, signature: signed.signature as Uint8Array, snapshot };
};

describe("a panic in the core", () => {
  it("rejects and leaves the core usable", async () => {
    const { bob, ciphertext, pair, signature, snapshot } = await setUp();
    const receiver = snapshot(bob, { signedPreKeys: [{ id: 7, keyPair: pair, signature }] });
    const address = new core.ProtocolAddress("alice", 1);
    const stack = wasmStack();
    const mock = noRandomness();

    await expect(core.decryptPreKeyWithSnapshot(receiver, address, ciphertext)).rejects.toThrow(/^the core failed: /);
    expect(wasmStack()).toBe(stack);

    mock.mockRestore();
    const next = new core.ProtocolAddress("alice", 1);
    const { plaintext } = await core.decryptPreKeyWithSnapshot(receiver, next, ciphertext);
    expect(plaintext).toEqual(new Uint8Array([1]));
    expect(wasmStack()).toBe(stack);
  });
});
