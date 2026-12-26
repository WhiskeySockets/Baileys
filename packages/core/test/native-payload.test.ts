import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import nodeCrypto from "node:crypto";
import { createRequire } from "node:module";
import type { SignalSnapshot } from "../dist/index.js";

// The CommonJS build reads node:crypto through live bindings, so spies reach it.
const core = createRequire(import.meta.url)(
  "../dist/index.cjs",
) as typeof import("../dist/index.js");

const refuse = () => {
  throw new Error("unsupported");
};

function refuseNodeCrypto() {
  jest.spyOn(nodeCrypto, "createCipheriv").mockImplementation(refuse);
  jest.spyOn(nodeCrypto, "createDecipheriv").mockImplementation(refuse);
  jest.spyOn(nodeCrypto, "createHmac").mockImplementation(refuse);
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error) => String(error),
  );
}

function makeParty() {
  const identity = core.generateIdentityKeyPair();
  return {
    identity: { public: identity.pubKey, private: identity.privKey },
    registrationId: core.generateRegistrationId(),
    signedPreKey: core.generateSignedPreKey(identity, 1),
    preKey: core.generatePreKey(1),
  };
}

/** Encrypts `plaintext` to a new session and returns how to open it. */
async function seal(plaintext: Uint8Array) {
  const alice = makeParty();
  const bob = makeParty();
  const bobAddress = new core.ProtocolAddress("222", 0);
  const aliceSnapshot: SignalSnapshot = {
    identity: alice.identity,
    registrationId: alice.registrationId,
  };
  const { changes } = await core.processBundleWithSnapshot(
    aliceSnapshot,
    bobAddress,
    {
      registrationId: bob.registrationId,
      identityKey: bob.identity.public,
      signedPreKey: {
        keyId: 1,
        publicKey: bob.signedPreKey.keyPair.pubKey,
        signature: bob.signedPreKey.signature,
      },
      preKey: { keyId: 1, publicKey: bob.preKey.keyPair.pubKey },
    },
  );
  const sealed = await core.encryptWithSnapshot(
    {
      ...aliceSnapshot,
      session: changes.session,
      peerIdentity: bob.identity.public,
    },
    bobAddress,
    plaintext,
  );
  const open = async (ciphertext = sealed.ciphertext) =>
    core.decryptPreKeyWithSnapshot(
      {
        identity: bob.identity,
        registrationId: bob.registrationId,
        preKeys: [
          {
            id: 1,
            keyPair: {
              public: bob.preKey.keyPair.pubKey,
              private: bob.preKey.keyPair.privKey,
            },
          },
        ],
        signedPreKeys: [
          {
            id: 1,
            keyPair: {
              public: bob.signedPreKey.keyPair.pubKey,
              private: bob.signedPreKey.keyPair.privKey,
            },
            signature: bob.signedPreKey.signature,
          },
        ],
      },
      new core.ProtocolAddress("111", 0),
      ciphertext,
    );
  return { ciphertext: sealed.ciphertext, open };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Signal CBC provider", () => {
  it("keeps short frames in WASM and uses runtime encryption for longer text", async () => {
    const cipher = jest.spyOn(nodeCrypto, "createCipheriv");
    const decipher = jest.spyOn(nodeCrypto, "createDecipheriv");
    const hmac = jest.spyOn(nodeCrypto, "createHmac");
    for (const length of [127, 128, 180]) {
      const input = Buffer.alloc(length, length);
      const { open } = await seal(input);
      expect(Buffer.from((await open()).plaintext)).toEqual(input);
      expect(cipher).toHaveBeenCalledTimes(length === 127 ? 0 : 1);
      expect(decipher).not.toHaveBeenCalled();
      expect(hmac).not.toHaveBeenCalled();
      jest.clearAllMocks();
    }
  });

  it("falls back to WASM for text when the runtime cipher is unavailable", async () => {
    const input = Buffer.alloc(180, 7);
    const native = await seal(input);
    refuseNodeCrypto();
    expect(Buffer.from((await native.open()).plaintext)).toEqual(input);
    const wasm = await seal(input);
    jest.restoreAllMocks();
    expect(Buffer.from((await wasm.open()).plaintext)).toEqual(input);
  });
});

describe("Signal key agreement", () => {
  // Bun opens a first message with the runtime's X25519; its global selects that path here.
  const runtime = globalThis as { Bun?: object };
  beforeEach(() => {
    runtime.Bun = {};
  });
  afterEach(() => {
    delete runtime.Bun;
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["text", "x".repeat(32)],
    ["an object", {}],
    ["too few bytes", Buffer.alloc(31)],
  ])("falls back to WASM when the runtime returns %s", async (_, value) => {
    const input = Buffer.from("first message");
    const agree = jest.spyOn(nodeCrypto, "diffieHellman").mockReturnValue(value as never);
    const { open } = await seal(input);
    expect(Buffer.from((await open()).plaintext)).toEqual(input);
    expect(agree).toHaveBeenCalled();
  });

  it("falls back to WASM when an exported public key is not bytes", async () => {
    const createPublicKey = nodeCrypto.createPublicKey;
    const spy = jest.spyOn(nodeCrypto, "createPublicKey").mockImplementation(((input: never) => {
      const key = createPublicKey(input);
      return Object.defineProperty(key, "export", { value: () => undefined });
    }) as typeof createPublicKey);
    const input = Buffer.from("first message");
    const { open } = await seal(input);
    expect(Buffer.from((await open()).plaintext)).toEqual(input);
    expect(spy).toHaveBeenCalled();
  });
});

describe("large Signal payloads", () => {
  const large = new Uint8Array(20_000).map((_, i) => i);

  it("encrypts and decrypts when node:crypto refuses, as it can in FIPS mode", async () => {
    refuseNodeCrypto();
    const { open } = await seal(large);
    expect(Buffer.from((await open()).plaintext).equals(large)).toBe(true);
    expect(nodeCrypto.createCipheriv).toHaveBeenCalled();
    expect(nodeCrypto.createDecipheriv).toHaveBeenCalled();
    expect(nodeCrypto.createHmac).toHaveBeenCalled();
  });

  it("opens in WASM what node:crypto sealed, and the reverse", async () => {
    const native = await seal(large);
    refuseNodeCrypto();
    expect(Buffer.from((await native.open()).plaintext).equals(large)).toBe(true);
    const wasm = await seal(large);
    jest.restoreAllMocks();
    expect(Buffer.from((await wasm.open()).plaintext).equals(large)).toBe(true);
  });

  it("rejects a changed message with and without node:crypto", async () => {
    const { ciphertext, open } = await seal(large);
    for (const offset of [5_000, 15_000]) {
      const changed = Uint8Array.from(ciphertext);
      changed[offset]! ^= 1;
      const native = await rejection(open(changed));
      expect(native).toMatch(/MAC/i);
      refuseNodeCrypto();
      expect(await rejection(open(changed))).toBe(native);
      jest.restoreAllMocks();
    }
  });
});
