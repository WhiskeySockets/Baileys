import { describe, it, expect, jest } from "@jest/globals";
import { wasmContains } from "./helpers/wasm_stack.js";
import {
  _generatePreKeyBatch,
  calculateAgreement,
  generateIdentityKeyPair,
  generatePreKey,
  generateRegistrationId,
  generateSignedPreKey,
  verifySignature,
} from "../dist/index.js";

describe("keyhelper", () => {
  it("generates registration ids within the valid range", () => {
    for (let i = 0; i < 5; i++) {
      const id = generateRegistrationId();
      expect(id).toBeGreaterThanOrEqual(0);
      expect(id).toBeLessThan(1 << 14);
    }
  });

  it("creates signed pre-keys with valid signatures", () => {
    const identity = generateIdentityKeyPair();
    const signed = generateSignedPreKey(identity, 42);
    expect(signed.keyId).toBe(42);
    expect(signed.keyPair.pubKey.length).toBe(33);
    expect(signed.signature.length).toBe(64);
    expect(
      verifySignature(identity.pubKey, signed.keyPair.pubKey, signed.signature),
    ).toBe(true);
  });

  it("rejects invalid parameters", () => {
    // With tsify, invalid objects throw serde deserialization errors
    expect(() => generateSignedPreKey({} as any, 1)).toThrow();
    expect(() =>
      generateSignedPreKey({ pubKey: null, privKey: null } as any, 1),
    ).toThrow();
  });

  it("fails the whole batch on the second platform read and can retry", () => {
    const read = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    const sizes: number[] = [];
    const source = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(view => {
      sizes.push(view!.byteLength);
      if (sizes.length === 2) throw new Error("no entropy");
      return read(view);
    });
    try {
      expect(() => _generatePreKeyBatch(2049)).toThrow(/platform random failed/);
      expect(sizes).toEqual([65536, 32]);
      const retry = _generatePreKeyBatch(4);
      expect(sizes).toEqual([65536, 32, 128]);
      retry.fill(0);
    } finally {
      source.mockRestore();
    }
  });

  it.each([0, 1, 3, 4, 5, 27, 28, 29, 56])(
    "returns %i independent pairs with raw public keys in a batch",
    (count) => {
      const peer = generateIdentityKeyPair();
      const keys = new Set<string>();
      const packed = _generatePreKeyBatch(count);
      expect(packed).toHaveLength(count * 64);
      for (let offset = 0; offset < packed.length; offset += 64) {
        const secret = packed.subarray(offset, offset + 32);
        const pub = packed.subarray(offset + 32, offset + 64);
        expect(calculateAgreement(peer.pubKey, secret)).toEqual(
          calculateAgreement(pub, peer.privKey),
        );
        keys.add(Buffer.from(pub).toString("hex"));
      }
      packed.fill(0);
      expect(keys.size).toBe(count);
    },
  );

  it("writes into the given buffer only if it has the size of the batch", () => {
    const right = new Uint8Array(128);
    expect(_generatePreKeyBatch(2, right)).toBe(right);
    const [first, firstPub, second, secondPub] = [0, 32, 64, 96].map(start => right.subarray(start, start + 32));
    expect(calculateAgreement(firstPub!, second!)).toEqual(calculateAgreement(secondPub!, first!));
    expect(firstPub).not.toEqual(secondPub);
    right.fill(0);
    expect(_generatePreKeyBatch(0, new Uint8Array(64))).toHaveLength(0);
  });

  it.each([4, 28, 31, 812])(
    "leaves no private key bytes in WASM memory after generating %i keys",
    (count) => {
      const packed = _generatePreKeyBatch(count);
      try {
        expect(packed).toHaveLength(count * 64);
        for (let offset = 0; offset < packed.length; offset += 64) {
          const secret = packed.subarray(offset, offset + 32);
          // Check both the full key and its upper half in case the allocator reused leading words.
          expect(wasmContains(Buffer.from(secret))).toBe(false);
          expect(wasmContains(Buffer.from(secret.subarray(16)))).toBe(false);
        }
      } finally {
        packed.fill(0);
      }
    },
  );

  it("leaves no random bytes in WASM memory after a failed random read", () => {
    const captured: Buffer[] = [];
    let calls = 0;
    const source = jest
      .spyOn(globalThis.crypto, "getRandomValues")
      .mockImplementation((view) => {
        calls++;
        if (calls === 2) throw new Error("no entropy");
        const bytes = new Uint8Array(
          view!.buffer,
          view!.byteOffset,
          view!.byteLength,
        );
        for (let i = 0; i < bytes.length; i += 32) {
          const marker = Buffer.alloc(32);
          marker.writeUInt32LE((0x51a70000 + (i >> 5)) >>> 0, 0);
          marker.writeUInt32LE((0x9e3779b9 ^ (i >> 5)) >>> 0, 16);
          marker.writeUInt32LE((0x85ebca6b ^ i) >>> 0, 20);
          marker.writeUInt32LE((0xc2b2ae35 ^ (i * 3)) >>> 0, 24);
          marker.writeUInt32LE((0x27d4eb2f ^ (i * 7)) >>> 0, 28);
          bytes.set(marker, i);
          captured.push(marker);
        }
        return view;
      });
    try {
      expect(() => _generatePreKeyBatch(2049)).toThrow(/platform random failed/);
      expect(calls).toBe(2);
      expect(captured.length).toBe(2048);
      for (const marker of captured) {
        expect(wasmContains(marker)).toBe(false);
        expect(wasmContains(marker.subarray(16))).toBe(false);
      }
    } finally {
      source.mockRestore();
    }
  });

  it("generates unsigned pre-keys", () => {
    const preKey = generatePreKey(7);
    expect(preKey.keyId).toBe(7);
    expect(preKey.keyPair.privKey.length).toBe(32);
    expect(preKey.keyPair.pubKey.length).toBe(33);
  });
});
