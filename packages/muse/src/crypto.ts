import crypto from 'node:crypto';
import { proto, writeRandomPadMax16 } from 'baileys';
import type { WasaRootSecretEntry, WasaRootSecretRecord } from './store.js';

export interface WasaEncryptParams {
  rootSecret: Uint8Array;
  stanzaId: string;
  senderLidJid: string;
  botJid: string;
  plaintext: Uint8Array;
}

export interface WasaCiphertext {
  /** 12-byte AES-256-GCM nonce. */
  encIv: Uint8Array;
  /** `ciphertext || tag` (16-byte GCM authentication tag appended). */
  encPayload: Uint8Array;
}

export interface WasaDecryptParams {
  rootSecret: Uint8Array;
  stanzaId: string;
  senderLidJid: string;
  botJid: string;
  encIv: Uint8Array;
  encPayload: Uint8Array;
}

export interface MsmsgEncryptParams {
  rootSecret: Uint8Array;
  stanzaId: string;
  senderLidJid: string;
  botJid: string;
  plaintext: Uint8Array;
}

export interface MsmsgDecryptParams {
  rootSecret: Uint8Array;
  stanzaId: string;
  editTargetId?: string;
  botJid: string;
  selfJids: string[];
  encBytes: Uint8Array;
}

export interface MsmsgDecryptResult {
  plaintext: Uint8Array;
  matchedSelfJid: string;
  matchedStanzaId: string;
}

const BOT_MESSAGE_HKDF_INFO = Buffer.from('Bot Message', 'utf8');
const ZERO_SALT_32 = Buffer.alloc(32, 0);
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const ROOT_SECRET_LENGTH = 32;

function assertRootSecretLength(rootSecret: Uint8Array): void {
  if (rootSecret.length !== ROOT_SECRET_LENGTH) {
    throw new Error(`WASA root secret must be ${ROOT_SECRET_LENGTH} bytes, got ${rootSecret.length}`);
  }
}

function stripValidPkcs7Padding(buf: Uint8Array): Uint8Array {
  if (buf.length === 0) {
    return buf;
  }
  const padLen = buf[buf.length - 1] ?? 0;
  if (padLen === 0 || padLen > 16 || padLen > buf.length) {
    return buf;
  }
  for (let i = buf.length - padLen; i < buf.length; i += 1) {
    if (buf[i] !== padLen) {
      return buf;
    }
  }
  return buf.subarray(0, buf.length - padLen);
}

export interface SelectRootSecretOptions {
  /** When `true`, refuses to fall back to an inactive (`status !== 1`) 32-byte entry. */
  strict?: boolean;
}

/** Picks the active (`status === 1`) 32-byte WASA root secret entry, or falls back to the first valid 32-byte entry unless `strict: true`. */
export function selectActiveRootSecret(
  record: WasaRootSecretRecord,
  options: SelectRootSecretOptions = {},
): WasaRootSecretEntry | null {
  const validEntries = record.entries.filter((entry) => entry.secret.length === ROOT_SECRET_LENGTH);
  const active = validEntries.find((entry) => entry.status === 1);
  if (active) {
    return active;
  }
  return options.strict ? null : (validEntries[0] ?? null);
}

/**
 * Derives the 32-byte WASA AES-256-GCM key via two-step HKDF-SHA256:
 * `HKDF(rootSecret, 0x00*32, "Bot Message")` -> `HKDF(botMessageKey, 0x00*32, stanzaId + senderLidJid + botJid)`.
 */
export function deriveWasaMessageKey(
  rootSecret: Uint8Array,
  stanzaId: string,
  senderLidJid: string,
  botJid: string,
): Uint8Array {
  assertRootSecretLength(rootSecret);

  const botMessageKey = Buffer.from(
    crypto.hkdfSync('sha256', rootSecret, ZERO_SALT_32, BOT_MESSAGE_HKDF_INFO, ROOT_SECRET_LENGTH),
  );
  const useCaseInfo = Buffer.from(`${stanzaId}${senderLidJid}${botJid}`, 'utf8');
  const derived = crypto.hkdfSync('sha256', botMessageKey, ZERO_SALT_32, useCaseInfo, ROOT_SECRET_LENGTH);
  return new Uint8Array(derived);
}

/** Builds the WASA AES-256-GCM AAD: `UTF8(stanzaId) || 0x00 || UTF8(senderLidJid)`. */
export function buildWasaAad(stanzaId: string, senderLidJid: string): Uint8Array {
  return Buffer.concat([
    Buffer.from(stanzaId, 'utf8'),
    Buffer.from([0x00]),
    Buffer.from(senderLidJid, 'utf8'),
  ]);
}

export function encryptWasaMessage(params: WasaEncryptParams): WasaCiphertext {
  const key = deriveWasaMessageKey(
    params.rootSecret,
    params.stanzaId,
    params.senderLidJid,
    params.botJid,
  );
  const aad = buildWasaAad(params.stanzaId, params.senderLidJid);
  const encIv = crypto.randomBytes(GCM_IV_LENGTH);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, encIv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(params.plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    encIv: new Uint8Array(encIv),
    encPayload: new Uint8Array(Buffer.concat([ciphertext, authTag])),
  };
}

export function decryptWasaMessage(params: WasaDecryptParams): Uint8Array {
  if (params.encIv.length !== GCM_IV_LENGTH) {
    throw new Error(`WASA encIv must be ${GCM_IV_LENGTH} bytes, got ${params.encIv.length}`);
  }
  if (params.encPayload.length < GCM_TAG_LENGTH) {
    throw new Error(`WASA encPayload too short: ${params.encPayload.length}`);
  }

  const key = deriveWasaMessageKey(
    params.rootSecret,
    params.stanzaId,
    params.senderLidJid,
    params.botJid,
  );
  const aad = buildWasaAad(params.stanzaId, params.senderLidJid);

  const payloadBuf = Buffer.from(params.encPayload);
  const ciphertext = payloadBuf.subarray(0, payloadBuf.length - GCM_TAG_LENGTH);
  const authTag = payloadBuf.subarray(payloadBuf.length - GCM_TAG_LENGTH);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, params.encIv);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return new Uint8Array(plaintext);
}

/**
 * Encrypts a serialized `proto.Message` into an `<enc v="2" type="msmsg">` `MessageSecretMessage` payload (bot -> user).
 * @internal Intended for test harnesses simulating bot-to-user `msmsg` stanzas.
 * @deprecated Internal test helper; not used by outbound client-to-bot WASA messages.
 */
export function encryptMsmsgPayload(params: MsmsgEncryptParams): Uint8Array {
  const key = deriveWasaMessageKey(
    params.rootSecret,
    params.stanzaId,
    params.senderLidJid,
    params.botJid,
  );
  const aad = buildWasaAad(params.stanzaId, params.botJid);
  const encIv = crypto.randomBytes(GCM_IV_LENGTH);
  const padded = writeRandomPadMax16(params.plaintext);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, encIv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const encPayload = Buffer.concat([ciphertext, authTag]);

  return proto.MessageSecretMessage.encode({
    version: 2,
    encIv,
    encPayload,
  }).finish();
}

/**
 * Decrypts an incoming `<enc v="2" type="msmsg">` `MessageSecretMessage` payload.
 * Preserves unpadded raw protobuf payloads (observed in live Muse responses) while stripping valid 1..16-byte PKCS#7 padding when present.
 */
export function decryptMsmsgPayload(params: MsmsgDecryptParams): MsmsgDecryptResult | null {
  assertRootSecretLength(params.rootSecret);

  let encIv: Uint8Array;
  let encPayload: Uint8Array;
  try {
    const decoded = proto.MessageSecretMessage.decode(params.encBytes);
    if (!decoded.encIv || !decoded.encPayload) {
      return null;
    }
    encIv = decoded.encIv;
    encPayload = decoded.encPayload;
  } catch {
    return null;
  }

  if (encIv.length !== GCM_IV_LENGTH || encPayload.length < GCM_TAG_LENGTH) {
    return null;
  }

  const candidateIds = params.editTargetId
    ? [params.stanzaId, params.editTargetId]
    : [params.stanzaId];
  const uniqueIds = [...new Set(candidateIds.filter((id) => id.length > 0))];
  const uniqueSelfJids = [...new Set(params.selfJids.filter((jid) => jid.length > 0))];

  const payloadBuf = Buffer.from(encPayload);
  const ciphertext = payloadBuf.subarray(0, payloadBuf.length - GCM_TAG_LENGTH);
  const authTag = payloadBuf.subarray(payloadBuf.length - GCM_TAG_LENGTH);

  for (const id of uniqueIds) {
    const aad = buildWasaAad(id, params.botJid);
    for (const selfJid of uniqueSelfJids) {
      try {
        const key = deriveWasaMessageKey(params.rootSecret, id, selfJid, params.botJid);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, encIv);
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const rawBytes = new Uint8Array(decrypted);
        const stripped = stripValidPkcs7Padding(rawBytes);
        let plaintext: Uint8Array = stripped;
        if (stripped.length < rawBytes.length) {
          let rawDecodes = false;
          let strippedDecodes = false;
          try {
            proto.Message.decode(rawBytes);
            rawDecodes = true;
          } catch {
            rawDecodes = false;
          }
          try {
            proto.Message.decode(stripped);
            strippedDecodes = true;
          } catch {
            strippedDecodes = false;
          }
          if (rawDecodes && !strippedDecodes) {
            plaintext = rawBytes;
          }
        }
        return {
          plaintext,
          matchedSelfJid: selfJid,
          matchedStanzaId: id,
        };
      } catch {
        continue;
      }
    }
  }

  return null;
}
