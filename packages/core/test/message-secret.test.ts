import { describe, it, expect } from "@jest/globals";
import { createDecipheriv, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  decryptAddon,
  decryptAddonWithCandidates,
  decryptBotMessage,
  decryptBotMessageWithCandidates,
  deriveAddonKey,
  deriveBotMessageKey,
  deriveBotMessageSecret,
  encryptAddon,
  encryptBotMessage,
} from "../dist/index.js";

type AddonVector = {
  name: string;
  useCase: string;
  stanzaId: string;
  originalSender: string;
  addonSender: string;
  secret: string;
  iv: string;
  plaintext: string;
  key: string;
  aad: string;
  ciphertext: string;
};

type BotVector = {
  name: string;
  msgId: string;
  targetSender: string;
  botJid: string;
  secret: string;
  botSecret: string;
  iv: string;
  plaintext: string;
  key: string;
  aad: string;
  ciphertext: string;
};

const kat: { addon: AddonVector[]; bot: BotVector[] } = JSON.parse(
  readFileSync(
    new URL("./fixtures/message-secret-kat.json", import.meta.url),
    "utf8",
  ),
);

const b = (hex: string) => Buffer.from(hex, "hex");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

// Independent reference: plain node:crypto, no shared code with the Rust side.
function nodeOpen(key: Buffer, iv: Buffer, aad: Buffer, payload: Buffer) {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(payload.subarray(payload.length - 16));
  if (aad.length) d.setAAD(aad);
  return Buffer.concat([
    d.update(payload.subarray(0, payload.length - 16)),
    d.final(),
  ]);
}

describe("message secret: addon known-answer vectors", () => {
  it.each(kat.addon.map((v) => [v.name, v] as const))(
    "%s matches byte for byte",
    (_, v) => {
      const key = deriveAddonKey(
        b(v.secret),
        v.stanzaId,
        v.originalSender,
        v.addonSender,
        v.useCase,
      );
      expect(hex(key)).toBe(v.key);

      const nodeKey = Buffer.from(
        hkdfSync(
          "sha256",
          b(v.secret),
          Buffer.alloc(32),
          Buffer.from(
            v.stanzaId + v.originalSender + v.addonSender + v.useCase,
          ),
          32,
        ),
      );
      expect(hex(nodeKey)).toBe(v.key);

      const sealed = encryptAddon(
        b(v.plaintext),
        b(v.secret),
        b(v.iv),
        v.stanzaId,
        v.originalSender,
        v.addonSender,
        v.useCase,
      );
      expect(hex(sealed)).toBe(v.ciphertext);

      const opened = decryptAddon(
        b(v.ciphertext),
        b(v.iv),
        b(v.secret),
        v.stanzaId,
        v.originalSender,
        v.addonSender,
        v.useCase,
      );
      expect(hex(opened)).toBe(v.plaintext);
      expect(hex(nodeOpen(nodeKey, b(v.iv), b(v.aad), b(v.ciphertext)))).toBe(
        v.plaintext,
      );
    },
  );

  it("returns the index of the first JID pair that authenticates", () => {
    const v = kat.addon.find((x) => x.name === "poll-vote-pn")!;
    const result = decryptAddonWithCandidates(
      b(v.ciphertext),
      b(v.iv),
      b(v.secret),
      v.stanzaId,
      v.useCase,
      ["100000000000001@lid", v.originalSender],
      ["100000000000002@lid", v.addonSender],
    );
    expect(result.index).toBe(1);
    expect(hex(result.plaintext)).toBe(v.plaintext);
  });

  it("throws when no pair authenticates or the secret is wrong", () => {
    const v = kat.addon[0]!;
    expect(() =>
      decryptAddonWithCandidates(
        b(v.ciphertext),
        b(v.iv),
        b(v.secret),
        v.stanzaId,
        v.useCase,
        ["x@lid"],
        ["y@lid"],
      ),
    ).toThrow(/tag/);
    const wrong = b(v.secret);
    wrong[0]! ^= 1;
    expect(() =>
      decryptAddon(
        b(v.ciphertext),
        b(v.iv),
        wrong,
        v.stanzaId,
        v.originalSender,
        v.addonSender,
        v.useCase,
      ),
    ).toThrow();
  });

  it("rejects unknown use cases and malformed envelopes", () => {
    const v = kat.addon[0]!;
    expect(() =>
      deriveAddonKey(b(v.secret), "id", "a", "b", "Report Token"),
    ).toThrow(/unknown addon use case/);
    expect(() =>
      decryptAddon(
        b(v.ciphertext),
        Buffer.alloc(8),
        b(v.secret),
        v.stanzaId,
        v.originalSender,
        v.addonSender,
        v.useCase,
      ),
    ).toThrow(/IV/);
    expect(() =>
      deriveAddonKey(Buffer.alloc(16), "id", "a", "b", "Poll Vote"),
    ).toThrow(/messageSecret/);
  });
});

describe("message secret: bot known-answer vectors", () => {
  it.each(kat.bot.map((v) => [v.name, v] as const))(
    "%s matches byte for byte",
    (_, v) => {
      expect(hex(deriveBotMessageSecret(b(v.secret)))).toBe(v.botSecret);
      expect(
        hex(
          deriveBotMessageKey(b(v.secret), v.msgId, v.targetSender, v.botJid),
        ),
      ).toBe(v.key);
      expect(
        hex(
          encryptBotMessage(
            b(v.plaintext),
            b(v.secret),
            b(v.iv),
            v.msgId,
            v.targetSender,
            v.botJid,
          ),
        ),
      ).toBe(v.ciphertext);
      expect(
        hex(
          decryptBotMessage(
            b(v.ciphertext),
            b(v.iv),
            b(v.secret),
            v.msgId,
            v.targetSender,
            v.botJid,
          ),
        ),
      ).toBe(v.plaintext);
      expect(
        hex(nodeOpen(b(v.key), b(v.iv), b(v.aad), b(v.ciphertext))),
      ).toBe(v.plaintext);
    },
  );

  it("tries candidates in order", () => {
    const v = kat.bot[0]!;
    const result = decryptBotMessageWithCandidates(
      b(v.ciphertext),
      b(v.iv),
      b(v.secret),
      ["EDIT_TARGET", v.msgId],
      [v.targetSender, v.targetSender],
      [v.botJid, v.botJid],
    );
    expect(result.index).toBe(1);
    expect(hex(result.plaintext)).toBe(v.plaintext);
  });
});
