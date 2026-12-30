import { afterEach, describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import { wasmContains, wasmMemory, wasmStack } from "./helpers/wasm_stack.js";
import { advanceSession, calculateAgreement, hkdf } from "../dist/index.js";

const bytes = (label: string) => createHash("sha256").update(label).digest();
const base64 = (input: Uint8Array) => Buffer.from(input).toString("base64");
const publicKey = (privateKey: Uint8Array) => {
  const base = new Uint8Array(32);
  base[0] = 9;
  return Buffer.concat([Buffer.of(5), calculateAgreement(base, privateKey)]);
};
const alice = publicKey(bytes("Alice identity"));
const bob = publicKey(bytes("Bob identity"));
const [aliceRatchet, bobRatchet] = [bytes("Alice ratchet"), bytes("Bob ratchet")];
const [root, chain, other] = [bytes("root"), bytes("chain"), bytes("other chain")].map(base64) as [string, string, string];
const plaintext = Buffer.concat([bytes("fixture 1"), bytes("fixture 2"), bytes("fixture 3")]);

const seal = (key: string, index = 0) =>
  advanceSession(
    true,
    alice,
    bob,
    [root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), key, base64(publicKey(bobRatchet)), other],
    [0, index, 3],
    [],
    plaintext,
  );

/** Bob, whose newest chain of Alice is `theirs` at `index`. */
const open = (frame: Uint8Array, theirs: string, key: string, index: number, older: string[] = []) =>
  advanceSession(
    false,
    bob,
    alice,
    [root, base64(bobRatchet), base64(publicKey(bobRatchet)), other, theirs, key],
    [1, 4, index],
    older,
    frame,
  );
const newRatchetChain = () =>
  base64(hkdf(calculateAgreement(publicKey(aliceRatchet), bobRatchet), 64, { salt: bytes("root"), info: "WhisperRatchet" }).subarray(32));
const previous = base64(publicKey(bytes("previous")));

const runtime = globalThis as { Bun?: object };
afterEach(() => {
  delete runtime.Bun;
});

// The allocator may overwrite the first words of a freed block.
const cleared = (...values: (Uint8Array | string)[]) => {
  for (const value of values) expect(wasmContains(Buffer.from(value).subarray(16))).toBe(false);
};

it("moves only the chain in use, and leaves no key or text in memory", () => {
  const [frame, sent, sentCounters] = seal(chain, 7)!;
  expect(sentCounters).toEqual([0, 8, 3]);
  expect([...sent.slice(0, 3), ...sent.slice(4)]).toEqual([
    root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), base64(publicKey(bobRatchet)), other,
  ]);
  cleared(plaintext, chain, root, sent[3]);

  const [opened, received, counters] = open(frame, base64(publicKey(aliceRatchet)), chain, 7)!;
  expect(Buffer.from(opened)).toEqual(plaintext);
  expect(received[5]).toBe(sent[3]);
  expect(counters).toEqual([1, 4, 8]);
  cleared(plaintext, chain, root, received[5]);
});

it.each([undefined, {}])("opens the first message of a new ratchet (Bun: %p)", bun => {
  const [frame, sent] = seal(newRatchetChain())!;
  if (bun) runtime.Bun = bun;
  const [opened, keys, counters] = open(frame, previous, chain, 9)!;
  expect(Buffer.from(opened)).toEqual(plaintext);
  const [nextRoot, secret, ours, ourKey, theirs, theirKey] = keys;
  expect([theirs, theirKey]).toEqual([base64(publicKey(aliceRatchet)), sent[3]]);
  expect(ours).toBe(base64(publicKey(Buffer.from(secret, "base64"))));
  expect(nextRoot).not.toBe(root);
  expect(counters).toEqual([3, 0, 1]);
  cleared(plaintext, root, base64(bobRatchet), nextRoot, secret, ourKey, theirKey);
});

describe("a receiving chain with skipped message keys", () => {
  const theirs = base64(publicKey(aliceRatchet));
  const receive = (frame: Uint8Array, key: string, index: number, skipped: Record<string, string>) =>
    advanceSession(false, bob, alice, [root, base64(bobRatchet), base64(publicKey(bobRatchet)), other, theirs, key],
      [1, 4, index], [], frame, skipped);

  it("leaves retention changes to snapshots and reports a counter beyond the peer limit", () => {
    const [afterGap] = seal(chain, 2002)!;
    const [tooFar] = seal(chain, 2003)!;
    expect(receive(afterGap, chain, 2, { 1: other })).toBeUndefined();
    expect(receive(tooFar, chain, 2, {})).toEqual([
      "decryptWhisper failed: InvalidMessage(Whisper, message counter exceeds future limit)",
    ]);
  });

  it("returns gap seeds in order and consumes only an authenticated, own, enumerable key", () => {
    const [first, sent] = seal(chain, 7)!;
    const [second, next] = seal(sent[3], 8)!;
    const [third, final] = seal(next[3], 9)!;
    const gap = receive(third, chain, 7, {});
    if (!gap || gap.length === 1 || !Array.isArray(gap[3])) throw new Error("gap not advanced");
    expect(gap[3]).toHaveLength(2);
    expect(gap[1][5]).toEqual(final[3]);
    const skipped = { 7: gap[3][0]!, 8: gap[3][1]! };
    for (const [frame, counter] of [[second, 8], [first, 7]] as const) {
      const result = receive(frame, final[3], 10, skipped);
      if (!result || result.length === 1) throw new Error("missing key");
      expect(result[0]).toEqual(new Uint8Array(plaintext));
      expect(result[1][5]).toBe(final[3]);
      expect(result[2][2]).toBe(10);
      expect(result[3]).toBe(counter);
    }
    for (const absent of [{}, Object.create(skipped), Object.defineProperty({}, "7", { value: skipped[7] })]) {
      expect(receive(first, final[3], 10, absent)).toEqual(["decryptWhisper failed: DuplicatedMessage(0, 7)"]);
    }
    const damaged = Uint8Array.from(first);
    damaged[damaged.length - 1]! ^= 1;
    expect(receive(damaged, final[3], 10, skipped)).toEqual(["decryptWhisper failed: BadMac"]);
    expect(Object.keys(skipped)).toEqual(["7", "8"]);
    cleared(plaintext, ...gap[3]);
  });
});

describe("leaves to the full operation", () => {
  const theirs = base64(publicKey(aliceRatchet));
  const [frame] = seal(chain, 7)!;
  const [first] = seal(newRatchetChain())!;
  const changed = (at: number) => {
    const copy = Uint8Array.from(frame);
    copy[at < 0 ? copy.length + at : at]! ^= 1;
    return copy;
  };

  it("opens the frames the cases below refuse", () => {
    expect(open(frame, theirs, chain, 7)).toBeDefined();
    expect(open(first, previous, chain, 9)).toBeDefined();
  });

  it.each([
    ["a message that was opened before", () => open(frame, theirs, chain, 8)],
    ["a message after a gap", () => open(frame, theirs, chain, 6)],
    ["a new ratchet that starts after a gap", () => open(frame, previous, chain, 7)],
    ["an older ratchet of the session", () => open(first, previous, chain, 9, [theirs])],
    ["a message of an archived session", () => open(frame, theirs, other, 7)],
    ["a failed MAC", () => open(changed(-1), theirs, chain, 7)],
    ["a changed text", () => open(changed(-12), theirs, chain, 7)],
    ["a cut message", () => open(frame.subarray(0, 5), theirs, chain, 7)],
    ["an empty message", () => open(new Uint8Array(), theirs, chain, 7)],
    ["another version", () => open(changed(0), theirs, chain, 7)],
  ])("%s", (_, call) => {
    expect(call()).toBeUndefined();
  });

  it("a message of another identity", () => {
    const keys = [root, base64(bobRatchet), base64(publicKey(bobRatchet)), other, theirs, chain];
    for (const [local, peer] of [
      [bob, bob],
      [alice, alice],
      [bob, bob.subarray(0, 20)],
      [new Uint8Array(33), alice],
    ] as const) {
      expect(advanceSession(false, local, peer, keys, [1, 4, 7], [], frame)).toBeUndefined();
    }
  });

  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, 2 ** 32 - 2, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 7, "7", "", true, {}])(
    "%p as a counter",
    (value) => {
      const keys = [root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), chain, base64(publicKey(bobRatchet)), other];
      const send = (counters: unknown[]) => advanceSession(true, alice, bob, keys, counters as number[], [], plaintext);
      expect(send([0, 7, 3])).toBeDefined();
      for (const at of [0, 1, 2]) expect(send([0, 7, 3].map((count, i) => (i === at ? value : count)))).toBeUndefined();
      expect(send([0, 7])).toBeUndefined();
      expect(send([0, 7, 3, 1])).toBeUndefined();
    },
  );

  it("a key that is missing or not a key, however often", () => {
    const keys = [root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), chain, base64(publicKey(bobRatchet)), other];
    const send = (list: unknown[], older: unknown[] = []) =>
      advanceSession(true, alice, bob, list as string[], [0, 7, 3], older as string[], plaintext);
    const expected = send(keys)![0];
    for (let round = 0; round < 50; round++) {
      for (const wrong of [undefined, null, 5, {}, "", "not a key", root.slice(4)]) {
        for (let at = 0; at < keys.length; at++) {
          expect(send(keys.map((key, i) => (i === at ? wrong : key)))).toBeUndefined();
        }
      }
      expect(send(keys.slice(1))).toBeUndefined();
      expect(send(keys, [undefined])).toBeUndefined();
    }
    expect(send(keys)![0]).toEqual(expected);
  });

  it("an argument of another type, without keeping memory", () => {
    const keys = [root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), chain, base64(publicKey(bobRatchet)), other];
    const args = [true, alice, bob, keys, [0, 7, 3], [], plaintext];
    const call = (list: unknown[]) => advanceSession(...(list as Parameters<typeof advanceSession>));
    expect(call(args)).toBeDefined();
    const before = wasmMemory();
    for (let round = 0; round < 5000; round++) {
      const wrong = [undefined, null, "text", 5, {}][round % 5];
      for (let at = 1; at < args.length; at++) {
        if (call(args.map((arg, i) => (i === at ? wrong : arg)))) throw new Error(`argument ${at}: ${String(wrong)}`);
      }
    }
    expect(wasmMemory()).toBe(before);
  });

  it("accepts cross-realm Uint8Array/Buffer and rejects non-Uint8Array views", async () => {
    const vm = await import("node:vm");
    const keys = [root, base64(aliceRatchet), base64(publicKey(aliceRatchet)), chain, base64(publicKey(bobRatchet)), other];
    const expected = advanceSession(true, alice, bob, keys, [0, 7, 3], [], plaintext)![0];
    const crossRealm = (bytes: Uint8Array) => {
      const copy = vm.runInNewContext(`new Uint8Array(${bytes.length})`) as Uint8Array;
      copy.set(bytes);
      return copy;
    };
    expect(advanceSession(true, crossRealm(alice), crossRealm(bob), keys, [0, 7, 3], [], crossRealm(plaintext))![0]).toEqual(expected);

    const args = [true, alice, bob, keys, [0, 7, 3], [], plaintext];
    const call = (list: unknown[]) => advanceSession(...(list as Parameters<typeof advanceSession>));
    for (const at of [1, 2, 6]) {
      const raw = args[at] as Uint8Array;
      for (const bad of [
        new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength),
        new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
        new Float32Array(new ArrayBuffer(36)),
        new DataView(raw.buffer, raw.byteOffset, raw.byteLength),
      ]) {
        expect(call(args.map((arg, i) => (i === at ? bad : arg)))).toBeUndefined();
      }
    }
  });
});

it("restores the WASM stack if the binding traps", () => {
  const stack = wasmStack();
  // Throw inside a WASM import, after the binding has reserved stack space.
  const keys = new Proxy([root], {
    get() {
      throw new WebAssembly.RuntimeError("unreachable");
    },
  });
  expect(() => advanceSession(true, alice, bob, keys, [0, 0, 0], [], plaintext)).toThrow();
  expect(wasmStack()).toBe(stack);
});
