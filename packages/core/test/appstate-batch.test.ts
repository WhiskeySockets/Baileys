import { createCipheriv } from "node:crypto";
import { describe, expect, it } from "@jest/globals";
import { proto } from "baileys";
import {
  type AppStateBatch,
  expandAppStateKeys,
  generateContentMac,
  generateIndexMac,
  processAppStatePatch,
  processAppStateSnapshot,
} from "../dist/index.js";

const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation;
const name = "regular_low";
const keyData = new Uint8Array(32).fill(7);
const keyId = Buffer.from("fixture-key");
const keys = new Map([[keyId.toString("base64"), keyData]]);
const expanded = expandAppStateKeys(keyData);

const record = (chat: string, operation: proto.SyncdMutation.SyncdOperation) => {
  const index = Buffer.from(JSON.stringify(["mute", chat]));
  const plaintext = proto.SyncActionData.encode({
    index,
    value: { timestamp: 1, muteAction: { muted: operation === SET } },
    padding: new Uint8Array(0),
    version: 2,
  }).finish();
  const iv = Buffer.alloc(16, 9);
  const cipher = createCipheriv("aes-256-cbc", expanded.valueEncryptionKey, iv);
  const content = Buffer.concat([iv, cipher.update(plaintext), cipher.final()]);
  const mac = generateContentMac(operation + 1, content, keyId, expanded.valueMacKey);
  return {
    index: { blob: generateIndexMac(index, expanded.indexKey) },
    value: { blob: Buffer.concat([content, mac]) },
    keyId: { id: keyId },
  };
};

/** `[chat, operation]` of everything a batch returns, matched the way a caller does. */
const read = (batch: AppStateBatch) => {
  const operations = batch.operations();
  const actions = batch.actions();
  expect(operations).toHaveLength(actions.length);
  return actions.map((bytes, position) => {
    const { index, value } = proto.SyncActionData.decode(bytes);
    const [, chat] = JSON.parse(Buffer.from(index!).toString()) as string[];
    return [chat, operations[position], value?.muteAction?.muted];
  });
};

const patch = (mutations: proto.ISyncdMutation[]) =>
  processAppStatePatch(
    name,
    proto.SyncdPatch.encode({ version: { version: 2 }, mutations, keyId: { id: keyId } }).finish(),
    1n,
    new Uint8Array(128),
    keys,
    new Map(),
    false,
  );

describe("AppStateBatch.operations", () => {
  it("returns the operation of every action of a patch, in order", () => {
    const batch = patch([
      { operation: SET, record: record("a", SET) },
      { operation: REMOVE, record: record("b", REMOVE) },
      { operation: REMOVE, record: record("c", REMOVE) },
      { operation: SET, record: record("d", SET) },
    ]);
    expect(read(batch)).toEqual([
      ["a", SET, true],
      ["b", REMOVE, false],
      ["c", REMOVE, false],
      ["d", SET, true],
    ]);
    batch.free();
  });

  it("stays in step when a mutation has no record or no operation", () => {
    const batch = patch([
      { operation: REMOVE },
      { record: record("a", SET) },
      { operation: SET },
      { operation: REMOVE, record: record("b", REMOVE) },
    ]);
    expect(read(batch)).toEqual([
      ["a", SET, true],
      ["b", REMOVE, false],
    ]);
    batch.free();
  });

  it("keeps both operations when a patch replaces one entry", () => {
    const batch = patch([
      { operation: REMOVE, record: record("a", REMOVE) },
      { operation: SET, record: record("a", SET) },
    ]);
    expect(read(batch)).toEqual([
      ["a", REMOVE, false],
      ["a", SET, true],
    ]);
    batch.free();
  });

  it("reports every action of a snapshot as SET", () => {
    const bytes = proto.SyncdSnapshot.encode({
      version: { version: 1 },
      records: [record("a", SET), record("b", SET)],
      keyId: { id: keyId },
    }).finish();
    const batch = processAppStateSnapshot(name, bytes, keys, false);
    expect(read(batch)).toEqual([
      ["a", SET, true],
      ["b", SET, true],
    ]);
    batch.free();
  });

  it("is empty for a patch without mutations", () => {
    const batch = patch([]);
    expect(batch.operations()).toEqual(new Uint8Array(0));
    batch.free();
  });
});
