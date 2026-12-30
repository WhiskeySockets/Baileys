import { describe, it, expect, jest } from "@jest/globals";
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

  it("generates unsigned pre-keys", () => {
    const preKey = generatePreKey(7);
    expect(preKey.keyId).toBe(7);
    expect(preKey.keyPair.privKey.length).toBe(32);
    expect(preKey.keyPair.pubKey.length).toBe(33);
  });
});
