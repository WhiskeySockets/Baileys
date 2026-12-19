import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseWasaRootSecretFromSyncActionData } from '../src/syncd.js';

function encodeVarint(value: bigint): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeLenDelimited(fieldNumber: number, payload: Uint8Array): Buffer {
  const tag = encodeVarint(BigInt((fieldNumber << 3) | 2));
  const len = encodeVarint(BigInt(payload.length));
  return Buffer.concat([tag, len, payload]);
}

function encodeVarintField(fieldNumber: number, value: bigint): Buffer {
  const tag = encodeVarint(BigInt((fieldNumber << 3) | 0));
  return Buffer.concat([tag, encodeVarint(value)]);
}

describe('syncd', () => {
  it('parses WasaRootSecretAction from SyncActionData field 89', () => {
    const secret = new Uint8Array(32).fill(0xab);
    const entryBytes = Buffer.concat([
      encodeLenDelimited(1, Buffer.from('ROOT_SECRET_ID_0001', 'utf8')),
      encodeLenDelimited(2, secret),
      encodeVarintField(3, 1n),
      encodeVarintField(4, 1n),
    ]);
    const actionBytes = encodeLenDelimited(1, entryBytes);
    const syncActionValueBytes = encodeLenDelimited(89, actionBytes);
    const indexBytes = Buffer.from(
      JSON.stringify(['wasa_root_secret', '1000000000000001@bot']),
      'utf8',
    );
    const syncActionDataBytes = Buffer.concat([
      encodeLenDelimited(1, indexBytes),
      encodeLenDelimited(2, syncActionValueBytes),
    ]);

    const parsed = parseWasaRootSecretFromSyncActionData(syncActionDataBytes);
    assert.ok(parsed);
    assert.equal(parsed.botJid, '1000000000000001@bot');
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0]?.id, 'ROOT_SECRET_ID_0001');
    assert.equal(parsed.entries[0]?.epoch, '1');
    assert.equal(parsed.entries[0]?.status, 1);
    assert.deepEqual(parsed.entries[0]?.secret, secret);
  });

  it('returns null for unrelated SyncActionData indexes', () => {
    const syncActionDataBytes = Buffer.concat([
      encodeLenDelimited(1, Buffer.from(JSON.stringify(['archive', '123@s.whatsapp.net']), 'utf8')),
      encodeLenDelimited(2, Buffer.from([0x08, 0x01])),
    ]);

    assert.equal(parseWasaRootSecretFromSyncActionData(syncActionDataBytes), null);
  });

  it('returns null for truncated or malformed bytes', () => {
    assert.equal(parseWasaRootSecretFromSyncActionData(new Uint8Array([0xff, 0xff])), null);
  });

  it('rejects non-32-byte secrets and decodes signed int64 negative epochs', () => {
    const badEntry = Buffer.concat([
      encodeLenDelimited(1, Buffer.from('BAD_ID', 'utf8')),
      encodeLenDelimited(2, Buffer.alloc(16, 0x11)),
      Buffer.from([0x18, 0x01, 0x20, 0x01]),
    ]);
    const validSecret = new Uint8Array(32).fill(0x22);
    const negOneVarint = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    const goodEntry = Buffer.concat([
      encodeLenDelimited(1, Buffer.from('GOOD_ID', 'utf8')),
      encodeLenDelimited(2, validSecret),
      Buffer.from([0x18]),
      negOneVarint,
      Buffer.from([0x20, 0x01]),
    ]);
    const actionBytes = Buffer.concat([
      encodeLenDelimited(1, badEntry),
      encodeLenDelimited(1, goodEntry),
    ]);
    const valueBytes = encodeLenDelimited(89, actionBytes);
    const indexBytes = Buffer.from(JSON.stringify(['wasa_root_secret', '1000000000000002@bot']), 'utf8');
    const dataBytes = Buffer.concat([
      encodeLenDelimited(1, indexBytes),
      encodeLenDelimited(2, valueBytes),
    ]);

    const parsed = parseWasaRootSecretFromSyncActionData(dataBytes);
    assert.ok(parsed);
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0]?.id, 'GOOD_ID');
    assert.equal(parsed.entries[0]?.epoch, '-1');
  });
});
