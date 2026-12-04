import { describe, it, expect } from "@jest/globals";
import { GroupSessionBuilder, ProtocolAddress, SenderKeyName } from "../dist/index.js";
import { FakeStorage } from "./helpers/fake_storage";

class RejectingPersistenceStorage extends FakeStorage {
  public failSenderKeyStore = true;
  public senderKeyLoadCount = 0;

  override async loadSenderKey(keyId: string): Promise<Uint8Array | undefined> {
    this.senderKeyLoadCount += 1;
    return super.loadSenderKey(keyId);
  }

  override async storeSenderKey(keyId: string, record: Uint8Array): Promise<void> {
    if (this.failSenderKeyStore) throw new Error("sender-key persistence failed");
    await super.storeSenderKey(keyId, record);
  }
}

describe("StorageAdapter Interop", () => {
  const aliceAddress = new ProtocolAddress("alice", 1);

  it("reloads the sender key when retrying a failed write", async () => {
    const storage = new RejectingPersistenceStorage();
    const builder = new GroupSessionBuilder(storage);
    const senderKeyName = new SenderKeyName("cache-test@g.us", aliceAddress);

    await expect(builder.create(senderKeyName)).rejects.toEqual(
      expect.stringContaining("sender-key persistence failed")
    );
    expect(storage.senderKeyLoadCount).toBe(1);

    storage.failSenderKeyStore = false;
    await builder.create(senderKeyName);

    expect(storage.senderKeyLoadCount).toBe(2);
    expect(storage.senderKeys.get(senderKeyName.toString())).toBeDefined();
  });

  it("reloads the sender key when the host removes the stored row", async () => {
    const storage = new RejectingPersistenceStorage();
    storage.failSenderKeyStore = false;
    const builder = new GroupSessionBuilder(storage);
    const name = new SenderKeyName("reload-test@g.us", aliceAddress);

    try {
      (await builder.create(name)).free();
      storage.senderKeys.delete(name.toString());
      (await builder.create(name)).free();

      expect(storage.senderKeyLoadCount).toBe(2);
      expect(storage.senderKeys.has(name.toString())).toBe(true);
    } finally {
      name.free();
      builder.free();
    }
  });
});
