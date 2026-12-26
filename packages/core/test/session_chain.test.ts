import { expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import { wasmContains, wasmStack } from "./helpers/wasm_stack.js";
import { advanceSessionChain, calculateAgreement, hkdf, receiveSessionRatchet, setLogger } from "../dist/index.js";

const bytes = (label: string) => createHash("sha256").update(label).digest();
const base64 = (input: Uint8Array) => Buffer.from(input).toString("base64");
const publicKey = (privateKey: Uint8Array) => {
  const base = new Uint8Array(32);
  base[0] = 9;
  return Buffer.concat([Buffer.of(5), calculateAgreement(base, privateKey)]);
};
const alice = publicKey(bytes("Alice identity"));
const bob = publicKey(bytes("Bob identity"));
const sending = publicKey(bytes("Alice ratchet"));
const privateKey = bytes("Bob ratchet");
const root = bytes("previous root");
const names = [base64(publicKey(privateKey)), base64(publicKey(bytes("previous receiver")))];
const plaintext = Buffer.concat([bytes("fixture 1"), bytes("fixture 2"), bytes("fixture 3")]);

const seal = (key: string) =>
  advanceSessionChain(true, alice, bob, base64(bob), base64(sending), key, 0, 0, plaintext)!;

const turn = (frame: Uint8Array, chains: readonly string[] = names) =>
  receiveSessionRatchet(bob, alice, base64(alice), chains, base64(privateKey), 4, base64(root), frame);

// The allocator may overwrite the first words of a freed block.
const cleared = (value: Uint8Array | string) =>
  expect(wasmContains(Buffer.from(value).subarray(16))).toBe(false);

it("erases the plaintext and base64 chain keys after an established send and receive", () => {
  const key = base64(bytes("existing chain"));
  const [frame, next] = seal(key);
  cleared(plaintext);
  cleared(key);
  cleared(next);

  const [opened, received] = advanceSessionChain(false, bob, alice, base64(alice), base64(sending), key, 0, 0, frame)!;
  expect(Buffer.from(opened)).toEqual(plaintext);
  expect(received).toBe(next);
  cleared(plaintext);
  cleared(key);
  cleared(received);
});

it("erases the ratchet input and output buffers before returning", () => {
  const shared = calculateAgreement(sending, privateKey);
  const key = hkdf(shared, 64, { salt: root, info: "WhisperRatchet" }).subarray(32);
  const [frame, expected] = seal(base64(key));
  const [opened, receiver, receiving, sender, fresh, sendingKey, nextRoot, previous] = turn(frame)!;
  expect(Buffer.from(opened)).toEqual(plaintext);
  expect(receiver).toBe(base64(sending));
  expect(receiving).toBe(expected);
  expect(previous).toBe(3);
  for (const value of [plaintext, base64(privateKey), base64(root), fresh, receiving, sendingKey, nextRoot]) {
    cleared(value);
  }
  expect(sender).toBe(base64(publicKey(Buffer.from(fresh, "base64"))));
});

it("restores the WASM stack if the ratchet binding traps", () => {
  const [frame] = seal(base64(bytes("chain")));
  const stack = wasmStack();
  // Throw inside a WASM import, after the binding has reserved stack space.
  const trap = Object.assign([...names], {
    includes(): never {
      throw new WebAssembly.RuntimeError("unreachable");
    },
  });
  expect(() => turn(frame, trap)).toThrow(/^the core failed: /);
  expect(wasmStack()).toBe(stack);
});

it("logs a failed MAC on a new ratchet, as the snapshot operation does", () => {
  const warnings: (string | undefined)[] = [];
  const quiet = () => {};
  setLogger({ level: "warn", trace: quiet, debug: quiet, info: quiet, warn: (_, message) => warnings.push(message), error: quiet });
  const [frame] = seal(base64(bytes("another chain")));
  expect(() => turn(frame)).toThrow("decryptWhisper failed: BadMac");
  expect(warnings).toEqual(["MAC verification failed"]);
});
