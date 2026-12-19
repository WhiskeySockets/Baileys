import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { proto } from 'baileys';
import {
  buildWasaAad,
  decryptMsmsgPayload,
  decryptWasaMessage,
  deriveWasaMessageKey,
  encryptMsmsgPayload,
  encryptWasaMessage,
  selectActiveRootSecret,
} from '../src/crypto.js';

describe('crypto', () => {
  const rootSecret = new Uint8Array(crypto.randomBytes(32));
  const botJid = '1000000000000001@bot';
  const senderLidJid = '10000000000001@lid';
  const stanzaId = 'STANZA_TEST_0001';

  it('derives deterministic 32-byte WASA key using stanzaId + senderLidJid + botJid', () => {
    const keyA = deriveWasaMessageKey(rootSecret, stanzaId, senderLidJid, botJid);
    const keyB = deriveWasaMessageKey(rootSecret, stanzaId, senderLidJid, botJid);
    const keySwapped = deriveWasaMessageKey(rootSecret, stanzaId, botJid, senderLidJid);

    assert.equal(keyA.length, 32);
    assert.deepEqual(keyA, keyB);
    assert.notDeepEqual(keyA, keySwapped);
  });

  it('rejects non-32-byte root secrets', () => {
    assert.throws(
      () => deriveWasaMessageKey(new Uint8Array(16), stanzaId, senderLidJid, botJid),
      /32 bytes/,
    );
  });

  it('builds AAD as UTF8(stanzaId) || 0x00 || UTF8(senderLidJid)', () => {
    const aad = buildWasaAad('ABC', '123@lid');
    const expected = Buffer.concat([
      Buffer.from('ABC', 'utf8'),
      Buffer.from([0x00]),
      Buffer.from('123@lid', 'utf8'),
    ]);
    assert.deepEqual(Buffer.from(aad), expected);
  });

  it('round-trips WASA AES-256-GCM encryption and rejects tampered ciphertext or wrong AAD', () => {
    const plaintext = new Uint8Array(Buffer.from('hello muse', 'utf8'));
    const encrypted = encryptWasaMessage({
      rootSecret,
      stanzaId,
      senderLidJid,
      botJid,
      plaintext,
    });

    assert.equal(encrypted.encIv.length, 12);
    assert.equal(encrypted.encPayload.length, plaintext.length + 16);

    const decrypted = decryptWasaMessage({
      rootSecret,
      stanzaId,
      senderLidJid,
      botJid,
      encIv: encrypted.encIv,
      encPayload: encrypted.encPayload,
    });
    assert.deepEqual(decrypted, plaintext);

    const tampered = new Uint8Array(encrypted.encPayload);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    assert.throws(() =>
      decryptWasaMessage({
        rootSecret,
        stanzaId,
        senderLidJid,
        botJid,
        encIv: encrypted.encIv,
        encPayload: tampered,
      }),
    );

    assert.throws(() =>
      decryptWasaMessage({
        rootSecret,
        stanzaId: 'DIFFERENT_ID',
        senderLidJid,
        botJid,
        encIv: encrypted.encIv,
        encPayload: encrypted.encPayload,
      }),
    );
  });

  it('round-trips msmsg MessageSecretMessage with padding stripped and candidate JID matching', () => {
    const payload = new Uint8Array(Buffer.from('{"test":true}', 'utf8'));
    const encBytes = encryptMsmsgPayload({
      rootSecret,
      stanzaId,
      senderLidJid,
      botJid,
      plaintext: payload,
    });

    const result = decryptMsmsgPayload({
      rootSecret,
      stanzaId,
      botJid,
      selfJids: ['5511999999999@s.whatsapp.net', senderLidJid],
      encBytes,
    });

    assert.ok(result);
    assert.deepEqual(result.plaintext, payload);
    assert.equal(result.matchedSelfJid, senderLidJid);
    assert.equal(result.matchedStanzaId, stanzaId);
  });

  it('preserves unpadded msmsg protobuf payloads ending in non-padding bytes such as 0x34 and binds AAD to botJid', () => {
    const rawPayload = Buffer.concat([Buffer.alloc(60, 0x61), Buffer.from([0x34])]);
    const key = deriveWasaMessageKey(rootSecret, stanzaId, senderLidJid, botJid);
    const aad = buildWasaAad(stanzaId, botJid);
    const encIv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, encIv);
    cipher.setAAD(aad);
    const encPayload = Buffer.concat([cipher.update(rawPayload), cipher.final(), cipher.getAuthTag()]);
    const encBytes = proto.MessageSecretMessage.encode({
      version: 2,
      encIv,
      encPayload,
    }).finish();

    const result = decryptMsmsgPayload({
      rootSecret,
      stanzaId,
      botJid,
      selfJids: [senderLidJid],
      encBytes,
    });

    assert.ok(result);
    assert.deepEqual(Buffer.from(result.plaintext), rawPayload);
  });

  it('returns null when msmsg decryption fails for all candidates', () => {
    const encBytes = encryptMsmsgPayload({
      rootSecret,
      stanzaId,
      senderLidJid,
      botJid,
      plaintext: new Uint8Array([1, 2, 3]),
    });

    const result = decryptMsmsgPayload({
      rootSecret: new Uint8Array(crypto.randomBytes(32)),
      stanzaId,
      botJid,
      selfJids: [senderLidJid],
      encBytes,
    });

    assert.equal(result, null);
  });

  it('preserves unpadded msmsg protobuf payloads whose final byte resembles PKCS#7 padding (0x01)', () => {
    const rawPayload = Buffer.from(proto.Message.encode({ conversation: 'A\u0001' }).finish());
    assert.equal(rawPayload[rawPayload.length - 1], 0x01);

    const key = deriveWasaMessageKey(rootSecret, stanzaId, senderLidJid, botJid);
    const aad = buildWasaAad(stanzaId, botJid);
    const encIv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, encIv);
    cipher.setAAD(aad);
    const encPayload = Buffer.concat([cipher.update(rawPayload), cipher.final(), cipher.getAuthTag()]);
    const encBytes = proto.MessageSecretMessage.encode({
      version: 2,
      encIv,
      encPayload,
    }).finish();

    const result = decryptMsmsgPayload({
      rootSecret,
      stanzaId,
      botJid,
      selfJids: [senderLidJid],
      encBytes,
    });

    assert.ok(result);
    assert.deepEqual(Buffer.from(result.plaintext), rawPayload);
    assert.equal(proto.Message.decode(result.plaintext).conversation, 'A\u0001');
  });

  it('selects active status=1 32-byte root secret entry', () => {
    const inactiveSecret = new Uint8Array(32).fill(1);
    const activeSecret = new Uint8Array(32).fill(2);

    const selected = selectActiveRootSecret({
      botJid,
      updatedAtMs: 1,
      entries: [
        { id: 'OLD', secret: inactiveSecret, epoch: '1', status: 0 },
        { id: 'BAD_LEN', secret: new Uint8Array(16), epoch: '2', status: 1 },
        { id: 'ACTIVE', secret: activeSecret, epoch: '3', status: 1 },
      ],
    });

    assert.ok(selected);
    assert.equal(selected.id, 'ACTIVE');
    assert.deepEqual(selected.secret, activeSecret);

    const inactiveOnly = {
      botJid,
      updatedAtMs: 1,
      entries: [{ id: 'OLD', secret: inactiveSecret, epoch: '1', status: 0 }],
    };
    assert.equal(selectActiveRootSecret(inactiveOnly)?.id, 'OLD');
    assert.equal(selectActiveRootSecret(inactiveOnly, { strict: true }), null);
  });
});
