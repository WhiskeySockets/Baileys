import { beforeEach, describe, it, expect } from "@jest/globals";
import { GroupCipher, GroupSessionBuilder, ProtocolAddress, SenderKeyName, setLogger } from "../dist/index.js";
import { FakeStorage } from "./helpers/fake_storage";

describe("Legacy SenderKey Migration", () => {
  /**
   * The JS libsignal omitted senderMessageKeys entirely when a state had none,
   * so a real upgraded auth state carries rows in this shape.
   */
  const shapes = [
    ["present but empty", { senderMessageKeys: [] }],
    ["omitted", {}],
    ["null", { senderMessageKeys: null }],
  ] as const satisfies readonly (readonly [string, Record<string, unknown>])[];

  it.each(shapes)("migrates a state whose senderMessageKeys is %s", async (_label, extra) => {
    const storage = new FakeStorage();
    const groupId = "120363021033254949@g.us";
    const sender = new ProtocolAddress("236395184570386", 81);

    const legacySenderKey = [
      {
        senderKeyId: 12345,
        senderChainKey: {
          iteration: 1,
          seed: { type: "Buffer", data: Array.from(Buffer.alloc(32, 1)) },
        },
        senderSigningKey: {
          public: { type: "Buffer", data: Array.from(Buffer.alloc(32, 2)) },
          private: { type: "Buffer", data: Array.from(Buffer.alloc(32, 3)) },
        },
        ...extra,
      },
    ];

    storage.senderKeys.set(
      `${groupId}::${sender.id}::${sender.deviceId}`,
      Buffer.from(JSON.stringify(legacySenderKey), "utf-8")
    );

    const cipher = new GroupCipher(storage, groupId, sender);
    const ciphertext = await cipher.encrypt(new Uint8Array([1, 2, 3]));

    expect(ciphertext.length).toBeGreaterThan(0);
  });
});

describe("stored sender key rows in other forms", () => {
  const groupId = "120363021033254949@g.us";
  const sender = new ProtocolAddress("alice", 1);
  const name = () => new SenderKeyName(groupId, sender);
  const bytes = new Uint8Array([1, 2, 3]);
  type Json = Record<string, any>;
  const warnings: string[] = [];
  const ignore = () => {};
  setLogger({
    level: "warn",
    trace: ignore,
    debug: ignore,
    info: ignore,
    warn: (_context: object, text?: string) => void warnings.push(text ?? ""),
    error: ignore,
  });
  beforeEach(() => void (warnings.length = 0));

  /** Alice has sent three messages, and Bob has only opened the last one, so two message keys wait in his row. */
  const setUp = async () => {
    const rows = new Map<string, any>();
    const store = (id: string) => ({
      legacySenderKeyWrites: true,
      loadSenderKey: async () => rows.get(id),
      storeSenderKey: async (_key: string, row: Uint8Array) => void rows.set(id, row),
    });
    const distribution = await new GroupSessionBuilder(store("alice")).create(name());
    const alice = new GroupCipher(store("alice"), groupId, sender);
    const sent = [await alice.encrypt(bytes), await alice.encrypt(bytes), await alice.encrypt(bytes)];
    await new GroupSessionBuilder(store("bob")).process(name(), distribution);
    await new GroupCipher(store("bob"), groupId, sender).decrypt(sent[2]!);
    const change = (row: string, edit: (state: Json) => void) => {
      const states = JSON.parse(Buffer.from(rows.get(row)).toString()) as Json[];
      edit(states[0]!);
      rows.set(row, Buffer.from(JSON.stringify(states)));
    };
    const cipher = (row: string) => new GroupCipher(store(row), groupId, sender);
    return { rows, sent, change, cipher, store };
  };

  it.each([2, "2"])("keeps the message keys of an object with indices and the length %j", async (length) => {
    const { sent, change, cipher } = await setUp();
    change("bob", (state) => {
      expect(state.senderMessageKeys).toHaveLength(2);
      state.senderMessageKeys = { ...state.senderMessageKeys, length };
    });
    expect(await cipher("bob").decrypt(sent[1]!)).toEqual(bytes);
    expect(await cipher("bob").decrypt(sent[0]!)).toEqual(bytes);
  });

  it.each([
    ["message keys without a length", (state: Json) => (state.senderMessageKeys = { ...state.senderMessageKeys })],
    ["message keys with a wrong length", (state: Json) => (state.senderMessageKeys = { length: 4_000_000_000 })],
    ["message keys that are text", (state: Json) => (state.senderMessageKeys = "other")],
  ])("opens later messages with %s", async (_label, edit) => {
    const { sent, change, cipher } = await setUp();
    change("bob", edit);
    expect(await cipher("bob").decrypt(await cipher("alice").encrypt(bytes))).toEqual(bytes);
    expect(new Set(warnings)).toEqual(new Set(["the skipped message keys of a stored sender key can't be read"]));
    // the key of a skipped message is gone, and that ends in an error, not in a wrong text
    expect(await cipher("bob").decrypt(sent[0]!).then(() => undefined, String)).toBeDefined();
  });

  it.each([
    ["seed is missing", (key: Json) => delete key.seed],
    ["seed is too short", (key: Json) => (key.seed = { type: "Buffer", data: "AAAA" })],
    ["seed has values that are no bytes", (key: Json) => (key.seed = { type: "Buffer", data: ["a", {}] })],
    ["iteration is missing", (key: Json) => delete key.iteration],
    ["iteration is text", (key: Json) => (key.iteration = "0")],
    ["iteration is negative", (key: Json) => (key.iteration = -1)],
  ])("loses only the message of a skipped key whose %s", async (_label, edit) => {
    const { sent, change, cipher } = await setUp();
    change("bob", (state) => edit(state.senderMessageKeys.find((key: Json) => key.iteration === 0)));
    expect(await cipher("bob").decrypt(sent[1]!)).toEqual(bytes);
    expect(warnings).toEqual(["some skipped message keys of a stored sender key can't be read"]);
    expect(await cipher("bob").decrypt(await cipher("alice").encrypt(bytes))).toEqual(bytes);
    expect(await cipher("bob").decrypt(sent[0]!).then(() => undefined, String)).toBeDefined();
  });

  const badPrivateKeys: [string, unknown][] = [
    ["not base64", { type: "Buffer", data: "other!" }],
    ["an object", { 0: 1, 1: 2 }],
  ];

  it.each(badPrivateKeys)("opens messages of a sender whose private key, which nobody needs, is %s", async (_label, key) => {
    const { sent, change, cipher } = await setUp();
    change("bob", (state) => (state.senderSigningKey.private = key));
    expect(await cipher("bob").decrypt(sent[0]!)).toEqual(bytes);
  });

  it.each(badPrivateKeys)("sends nothing with our own private key when it is %s, and leaves the row as it is", async (_label, key) => {
    const { rows, change, cipher } = await setUp();
    change("alice", (state) => (state.senderSigningKey.private = key));
    const before = rows.get("alice");
    const error = await cipher("alice").encrypt(bytes).then(() => undefined, String);
    expect(error).toBeDefined();
    expect(error).not.toContain("other");
    expect(rows.get("alice")).toBe(before);
  });

  it("reads a row that a store gives as Buffer JSON with base64", async () => {
    const { rows, sent, cipher, store } = await setUp();
    const { data } = { data: Buffer.from(rows.get("bob")).toString("base64") };
    rows.set("bob", { type: "Buffer", data });
    expect(await cipher("bob").decrypt(sent[0]!)).toEqual(bytes);

    rows.set("alice", { type: "Buffer", data: Buffer.from(rows.get("alice")).toString("base64") });
    const again = await new GroupSessionBuilder(store("alice")).create(name());
    const reader = new Map<string, Uint8Array>();
    const other = {
      loadSenderKey: async (id: string) => reader.get(id),
      storeSenderKey: async (id: string, row: Uint8Array) => void reader.set(id, row),
    };
    await new GroupSessionBuilder(other).process(name(), again);
    // the key others have is still the one in use
    const next = await cipher("alice").encrypt(bytes);
    expect(await cipher("bob").decrypt(next)).toEqual(bytes);
    expect(await new GroupCipher(other, groupId, sender).decrypt(next)).toEqual(bytes);
  });

  it.each([
    ["text", "c29tZXRoaW5n"],
    ["a number", 5],
    ["an object", { a: 1 }],
    ["bytes after plain JSON", { 0: 91, 1: 93 }],
    ["bad base64", { type: "Buffer", data: "?" }],
    ["base64 of something else", { type: "Buffer", data: "c29tZXRoaW5n" }],
  ])("lets a new key take the place of a row that is %s", async (_label, row) => {
    const { rows, cipher, store } = await setUp();
    rows.set("alice", row);
    rows.set("bob", row);
    const distribution = await new GroupSessionBuilder(store("alice")).create(name());
    expect(new Set(warnings)).toEqual(new Set(["a stored sender key can't be read and counts as missing"]));
    await new GroupSessionBuilder(store("bob")).process(name(), distribution);
    expect(await cipher("bob").decrypt(await cipher("alice").encrypt(bytes))).toEqual(bytes);
  });
});
