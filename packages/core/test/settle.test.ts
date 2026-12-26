import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { wasmStack } from "./helpers/wasm_stack.js";
import * as core from "../dist/index.js";
import type { LegacySessionRecordV1, SignalSnapshot } from "../dist/index.js";

/**
 * Every call has to answer. One that throws or panics inside WASM must reject,
 * leave the calls made in the same turn alone and give its stack back.
 */

// A second copy of the core, so tests can prepare input without touching the first one.
const peer = createRequire(import.meta.url)("../dist/index.cjs") as typeof core;

const outcome = async (work: () => Promise<unknown>) => {
  let timer: NodeJS.Timeout;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, 1000, "never settled")));
  try {
    return await Promise.race([
      work().then(
        () => "done",
        (error) => (error instanceof Error ? error.message : String(error)),
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer!);
  }
};

const identity = peer.generateIdentityKeyPair();
const key = identity.pubKey;
const record = (baseKeyRole: number): LegacySessionRecordV1 => ({
  sessions: [
    {
      indexKey: key,
      session: {
        registrationId: 1,
        ratchet: {
          keyPair: { public: key, private: identity.privKey },
          lastRemoteEphemeralKey: key,
          previousCounter: 0,
          rootKey: new Uint8Array(32),
        },
        index: { baseKey: key, baseKeyRole, closedTimestamp: -1, usedAtMs: 0, createdAtMs: 0, remoteIdentityKey: key },
        chains: [],
        pendingPreKey: undefined,
      },
    },
  ],
});
const snapshot = (rest: object = {}) =>
  ({
    identity: { public: identity.pubKey, private: identity.privKey },
    registrationId: 1,
    preKeys: [],
    signedPreKeys: [],
    ...rest,
  }) as unknown as SignalSnapshot;
const bundle = {
  registrationId: 1,
  identityKey: key,
  signedPreKey: { keyId: 1, publicKey: key, signature: new Uint8Array(64) },
};
const bytes = new Uint8Array([51, 1, 2, 3]);

const calls = {
  encrypt: (value: SignalSnapshot, address: core.ProtocolAddress) => core.encryptWithSnapshot(value, address, bytes),
  "decrypt whisper": (value: SignalSnapshot, address: core.ProtocolAddress) =>
    core.decryptWhisperWithSnapshot(value, address, bytes),
  "decrypt prekey": (value: SignalSnapshot, address: core.ProtocolAddress) =>
    core.decryptPreKeyWithSnapshot(value, address, bytes),
  "process bundle": (value: SignalSnapshot, address: core.ProtocolAddress) =>
    core.processBundleWithSnapshot(value, address, bundle as never),
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a call into the core always settles", () => {
  describe.each(Object.entries(calls))("%s", (_name, call) => {
    const address = new core.ProtocolAddress("peer", 1);

    it("names the damaged session row", async () => {
      expect(await outcome(() => call(snapshot({ legacySession: { record: record(-1) } }), address))).toMatch(
        /^snapshot\.legacySession: /,
      );
      expect(await outcome(() => call(snapshot({ session: "text" }), address))).toMatch(/^snapshot\.session: /);
    });

    it("names the field and the type that was expected", async () => {
      const values = ["c29tZXRoaW5n", { privateKey: "c29tZXRoaW5n, expected c29tZXRoaW5n" }, { type: "c29tZXRoaW5n" }];
      for (const value of values) {
        const rows = [{ session: value }, { legacySession: { record: { sessions: [value] } } }, { legacySession: value }];
        for (const row of [...rows, { peerIdentity: value }, { preKeys: [value] }]) {
          const message = await outcome(() => call(snapshot(row), address));
          expect(message).toMatch(/^snapshot(\.\w+)?: (expected|missing field|cannot be converted)/);
          expect(message).not.toContain("c29tZXRoaW5n");
        }
      }
    });

    it("rejects other values it cannot read", async () => {
      expect(await outcome(() => call(snapshot({ registrationId: -1 }), address))).toMatch(/^snapshot: /);
      expect(await outcome(() => call(undefined as never, address))).not.toBe("never settled");
    });

    it("rejects a freed address", async () => {
      const freed = new core.ProtocolAddress("peer", 1);
      freed.free();
      expect(await outcome(() => call(snapshot(), freed))).toMatch(/null pointer/);
    });

    it("does not hold up calls made in the same turn", async () => {
      const damaged = snapshot({ legacySession: { record: record(-1) } });
      const [, next] = await Promise.all([
        outcome(() => call(damaged, address)),
        outcome(() => core.encryptWithSnapshot(snapshot(), address, bytes)),
      ]);
      expect(next).toMatch(/SessionNotFound/);
    });
  });

  it("rejects a bundle it cannot read", async () => {
    const address = new core.ProtocolAddress("peer", 1);
    const call = () => core.processBundleWithSnapshot(snapshot(), address, { ...bundle, identityKey: 5 } as never);
    expect(await outcome(call)).toMatch(/^bundle: /);
  });

  it("gives its stack back however often a row is damaged", () => {
    const before = wasmStack();
    const context = { identityKey: key, registrationId: 1 };
    // Each of these used to keep 64 bytes of the megabyte all sessions share.
    for (let i = 0; i < 20_000; i++) {
      expect(() => core.importLegacySessionRecordV1(record(-1), context)).toThrow(/^record: /);
    }

    expect(() => core.hkdf(bytes, 32, { info: 5 } as never)).toThrow(/^info: /);
    expect(() => core.generateSignedPreKey({} as never, 1)).toThrow(/^identityKeyPair: /);
    expect(wasmStack()).toBe(before);
    expect(core.generateKeyPair().pubKey).toHaveLength(33);
  });

  it("has no async function inside WASM, where a failure reaches nobody", () => {
    const declarations = readFileSync(new URL("../pkg/baileys_core.d.ts", import.meta.url), "utf8");
    const [api] = declarations.split("export type InitInput");
    const async = api!.split("\n").filter((line) => line.includes("): Promise<"));
    // only in some builds; it takes any value and turns every error into a rejection itself
    expect(async.filter((line) => !line.includes("function getAudioDuration("))).toEqual([]);
  });
});

/** Other implementations of these types have to go on fitting; `test:typecheck` checks it. */
export const cipherOfAnApp: core.GroupCipher = {
  encrypt: async (plaintext: Uint8Array) => plaintext,
  decrypt: async (ciphertext: Uint8Array) => ciphertext,
  free: () => {},
  [Symbol.dispose]: () => {},
};
export class BuilderOfAnApp extends core.GroupSessionBuilder {
  override create(name: core.SenderKeyName) {
    return super.create(name);
  }
}

describe("sender key calls", () => {
  const sender = new core.ProtocolAddress("alice", 1);
  const storage = () => {
    const rows = new Map<string, Uint8Array>();
    return {
      rows,
      loadSenderKey: async (id: string) => rows.get(id),
      storeSenderKey: async (id: string, row: Uint8Array) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        rows.set(id, row);
      },
    };
  };

  it("commits a combined group send before returning its distribution and ciphertext", async () => {
    const store = storage();
    const failure = new Error("could not save");
    const failing = {
      ...store,
      storeSenderKey: async () => {
        throw failure;
      },
    };
    const rejected = new core.GroupCipher(failing, "group", sender);
    await expect(rejected.encryptWithDistribution!(bytes)).rejects.toBe(failure);
    rejected.free();

    const cipher = new core.GroupCipher(store, "group", sender);
    const input = Buffer.from(bytes);
    const pending = cipher.encryptWithDistribution!(input);
    input.fill(0);
    const [ciphertext, distribution] = await pending;
    expect(store.rows.size).toBe(1);
    const receiver = storage();
    const message = core.SenderKeyDistributionMessage.deserialize(distribution);
    const name = new core.SenderKeyName("group", sender);
    const builder = new core.GroupSessionBuilder(receiver);
    await builder.process(name, message);
    builder.free();
    const reader = new core.GroupCipher(receiver, "group", sender);
    expect(await reader.decrypt(ciphertext)).toEqual(bytes);
    cipher.free();
    reader.free();
    name.free();
    message.free();
  });

  it("uses a new message key for each of two calls made at once", async () => {
    const store = storage();
    const name = new core.SenderKeyName("group", sender);
    const message = await new core.GroupSessionBuilder(store).create(name);
    const cipher = new core.GroupCipher(store, "group", sender);
    const sent = await Promise.all([cipher.encrypt(bytes), cipher.encrypt(bytes)]);

    const receiver = storage();
    await new core.GroupSessionBuilder(receiver).process(name, message);
    const reader = new core.GroupCipher(receiver, "group", sender);
    for (const ciphertext of sent) expect(await reader.decrypt(ciphertext)).toEqual(bytes);
  });

  it("uses the bytes from the moment of the call, whatever the caller does to them later", async () => {
    const store = storage();
    const receiver = storage();
    const name = new core.SenderKeyName("group", sender);
    const message = await new core.GroupSessionBuilder(store).create(name);
    await new core.GroupSessionBuilder(receiver).process(name, message);

    // a Buffer too: its `slice()` does not copy
    const plaintext = Buffer.from("as passed in");
    const encrypted = new core.GroupCipher(store, "group", sender).encrypt(plaintext);
    plaintext.fill(0);
    const ciphertext = Buffer.from(await encrypted);
    const decrypted = new core.GroupCipher(receiver, "group", sender).decrypt(ciphertext);
    ciphertext.fill(0);
    expect(Buffer.from(await decrypted).toString()).toBe("as passed in");
  });

  it("stores under the name the core uses, not under what a changed toString() gives", async () => {
    const ids: string[] = [];
    const store = storage();
    const seen = { ...store, storeSenderKey: (id: string, row: Uint8Array) => (ids.push(id), store.storeSenderKey(id, row)) };
    const name = new core.SenderKeyName("group", sender);
    const id = name.toString();
    name.toString = () => "for the log";
    const message = await new core.GroupSessionBuilder(seen).create(name);
    await new core.GroupSessionBuilder(seen).process(name, message);
    expect(new Set(ids)).toEqual(new Set([id]));
  });

  it("rejects with the error of the store, and gives out no ciphertext that was not saved", async () => {
    const store = storage();
    await new core.GroupSessionBuilder(store).create(new core.SenderKeyName("group", sender));
    const failure = new Error("disk full");
    const failing = { ...store, storeSenderKey: () => Promise.reject(failure) };
    await expect(new core.GroupCipher(failing, "group", sender).encrypt(bytes)).rejects.toBe(failure);
  });

  it("settles for a freed cipher and for rows of any kind", async () => {
    const freed = new core.GroupCipher(storage(), "group", sender);
    freed.free();
    expect(await outcome(() => freed.encrypt(bytes))).toMatch(/null pointer/);
    for (const row of [5, "text", {}, [], [-1], { data: [300] }, new Uint8Array([1, 2]), Buffer.from("[{}]")]) {
      const cipher = new core.GroupCipher({ ...storage(), loadSenderKey: () => row as never }, "group", sender);
      expect(await outcome(() => cipher.encrypt(bytes))).not.toMatch(/done|never settled/);
    }
  });
});
