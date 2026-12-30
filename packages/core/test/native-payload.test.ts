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

// The core picks a path by this global, which only Bun has.
const runtime = globalThis as { Bun?: object };
const runningOnBun = "Bun" in runtime;
afterEach(() => {
  if (!runningOnBun) delete runtime.Bun;
});

const notBytes = [
  ["nothing", undefined],
  ["null", null],
  ["text", "x".repeat(32)],
  ["an object", {}],
  ["an ArrayBuffer", new Uint8Array(32).fill(7).buffer],
  ["a DataView", new DataView(new Uint8Array(32).fill(7).buffer)],
  ["a Uint16Array", new Uint16Array(32).fill(7)],
  ["a Float32Array", new Float32Array(32).fill(7)],
] as const;

// Node 20.0 to 20.15 and 22.0 to 22.2 lack it. There the core does the key agreement itself.
const hasNativeCurve = typeof process.getBuiltinModule === "function";
const expectNativeCurve = (spy: unknown) =>
  hasNativeCurve ? expect(spy).toHaveBeenCalled() : expect(spy).not.toHaveBeenCalled();

/** Opens it in WASM, so a wrong result that both sides share doesn't pass. */
const openInWasm = async ({ open }: Awaited<ReturnType<typeof seal>>) => {
  jest.restoreAllMocks();
  if (runningOnBun) jest.spyOn(nodeCrypto, "createPrivateKey").mockImplementation(refuse);
  else delete runtime.Bun;
  refuseNodeCrypto();
  return Buffer.from((await open()).plaintext);
};

describe("Signal CBC provider", () => {
  const thresholds: [string, number][] = [["Bun", 128]];
  if (!runningOnBun) thresholds.push(["Node", 400]);
  it.each(thresholds)("encrypts a text with the runtime from the size where it is faster on %s", async (name, first) => {
    if (!runningOnBun && name === "Bun") runtime.Bun = {};
    const cipher = jest.spyOn(nodeCrypto, "createCipheriv");
    const decipher = jest.spyOn(nodeCrypto, "createDecipheriv");
    const hmac = jest.spyOn(nodeCrypto, "createHmac");
    for (const length of [first - 1, first]) {
      const input = Buffer.alloc(length, length);
      const { open } = await seal(input);
      expect(Buffer.from((await open()).plaintext)).toEqual(input);
      expect(cipher).toHaveBeenCalledTimes(length === first ? 1 : 0);
      expect(decipher).not.toHaveBeenCalled();
      expect(hmac).not.toHaveBeenCalled();
      jest.clearAllMocks();
    }
  });

  it("falls back to WASM for text when the runtime cipher is unavailable", async () => {
    const input = Buffer.alloc(400, 7);
    const native = await seal(input);
    refuseNodeCrypto();
    expect(Buffer.from((await native.open()).plaintext)).toEqual(input);
    const wasm = await seal(input);
    jest.restoreAllMocks();
    expect(Buffer.from((await wasm.open()).plaintext)).toEqual(input);
  });

  it.each(notBytes)("falls back to WASM when a runtime cipher returns %s", async (_, value) => {
    const input = Buffer.alloc(20_000, 7);
    const broken = { update: () => value, final: () => value, digest: () => value };
    const spies = (["createCipheriv", "createDecipheriv", "createHmac"] as const).map((name) =>
      jest.spyOn(nodeCrypto, name).mockReturnValue(broken as never),
    );
    const sealed = await seal(input);
    expect(Buffer.from((await sealed.open()).plaintext)).toEqual(input);
    for (const spy of spies) expect(spy).toHaveBeenCalled();
    expect(await openInWasm(sealed)).toEqual(input);
  });

  it.each(notBytes)(
    "falls back to WASM when a runtime cipher final returns %s after valid update bytes",
    async (_, value) => {
      const input = Buffer.alloc(20_000, 7);
      const broken = { update: () => Buffer.alloc(16, 1), final: () => value };
      const spies = (["createCipheriv", "createDecipheriv"] as const).map((name) =>
        jest.spyOn(nodeCrypto, name).mockReturnValue(broken as never),
      );
      const sealed = await seal(input);
      expect(Buffer.from((await sealed.open()).plaintext)).toEqual(input);
      for (const spy of spies) expect(spy).toHaveBeenCalled();
      expect(await openInWasm(sealed)).toEqual(input);
    },
  );
});

describe("Signal key agreement", () => {
  // Bun opens a first message with the runtime's X25519.
  beforeEach(() => {
    if (!runningOnBun) runtime.Bun = {};
  });

  it.each([...notBytes, ["too few bytes", Buffer.alloc(31)] as const])(
    "falls back to WASM when the runtime returns %s",
    async (_, value) => {
      const input = Buffer.from("first message");
      const agree = jest.spyOn(nodeCrypto, "diffieHellman").mockReturnValue(value as never);
      const sealed = await seal(input);
      expect(Buffer.from((await sealed.open()).plaintext)).toEqual(input);
      expectNativeCurve(agree);
      expect(await openInWasm(sealed)).toEqual(input);
    },
  );

  it.each(["createPrivateKey", "createPublicKey", "diffieHellman"] as const)(
    "falls back to WASM when the runtime has no %s",
    async (name) => {
      const original = nodeCrypto[name];
      Object.assign(nodeCrypto, { [name]: undefined });
      try {
        const input = Buffer.from("first message");
        const { open } = await seal(input);
        expect(Buffer.from((await open()).plaintext)).toEqual(input);
      } finally {
        Object.assign(nodeCrypto, { [name]: original });
      }
    },
  );

  it.each(notBytes)("falls back to WASM when an exported public key is %s", async (_, value) => {
    const createPublicKey = nodeCrypto.createPublicKey;
    const spy = jest.spyOn(nodeCrypto, "createPublicKey").mockImplementation(((input: never) => {
      const key = createPublicKey(input);
      return Object.defineProperty(key, "export", { value: () => value });
    }) as typeof createPublicKey);
    const input = Buffer.from("first message");
    const sealed = await seal(input);
    expect(Buffer.from((await sealed.open()).plaintext)).toEqual(input);
    expectNativeCurve(spy);
    expect(await openInWasm(sealed)).toEqual(input);
  });

  (runningOnBun ? it.skip : it)("stays in WASM on Node", async () => {
    delete runtime.Bun;
    const agree = jest.spyOn(nodeCrypto, "diffieHellman");
    const input = Buffer.from("first message");
    const { open } = await seal(input);
    expect(Buffer.from((await open()).plaintext)).toEqual(input);
    expect(agree).not.toHaveBeenCalled();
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
