import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import type { MuseHost } from '../src/host.js';
import {
  downloadMuseMedia,
  downloadMuseMediaStream,
  downloadMuseMediaToFile,
  validateMmsUploadResult,
  validateOutboundMedia,
} from '../src/media.js';
import type { MuseMediaDescriptor } from '../src/wire.js';

function createMediaStubHost(
  streamFactory: () => Readable,
  onDownloadCall?: () => void,
): MuseHost {
  return {
    ownLid: () => undefined,
    ownPn: () => undefined,
    isConnected: () => true,
    generateStanzaId: () => 'STZ',
    getSignedDeviceIdentity: () => undefined,
    ensureBotSession: async () => {},
    hasSignalSession: async () => true,
    encryptSignal: async () => ({ type: 'msg', ciphertext: new Uint8Array() }),
    sendNode: async () => {},
    query: async () => ({ tag: 'iq', attrs: {} }),
    watchAck: () => ({ promise: Promise.resolve({}), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => {
      onDownloadCall?.();
      const chunks: Buffer[] = [];
      for await (const chunk of streamFactory()) {
        chunks.push(Buffer.from(chunk));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },
    downloadMmsStream: async () => {
      onDownloadCall?.();
      return streamFactory();
    },
    uploadMms: async () => ({
      mediaUrl: 'https://mmg.whatsapp.net/o1/v/t24/stub',
      directPath: '/o1/v/t24/stub',
      mediaKey: new Uint8Array(32).fill(1),
      fileSha256: new Uint8Array(32).fill(2),
      fileEncSha256: new Uint8Array(32).fill(3),
      fileLength: 10,
      mediaKeyTimestamp: 1700000000,
    }),
    onMsmsg: () => () => {},
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  };
}

function makeDescriptor(overrides: Partial<MuseMediaDescriptor> = {}): MuseMediaDescriptor {
  return {
    id: '01'.repeat(32),
    kind: 'generated',
    origin: 'file_metadata',
    directPath: '/o1/v/t24/f2/m231/test',
    mediaKey: new Uint8Array(32).fill(1),
    mimeType: 'image/jpeg',
    mediaType: 'image',
    ...overrides,
  };
}

describe('media', () => {
  it('downloads MMS media and verifies matching SHA-256 hash', async () => {
    const content = new Uint8Array(Buffer.from('decrypted image bytes', 'utf8'));
    const sha256 = new Uint8Array(crypto.createHash('sha256').update(content).digest());
    const descriptor = makeDescriptor({
      id: Buffer.from(sha256).toString('hex'),
      fileSha256: sha256,
    });

    const host = createMediaStubHost(() => Readable.from([Buffer.from(content)]));
    const result = await downloadMuseMedia(host, descriptor);
    assert.deepEqual(result, content);
  });

  it('rejects decrypted media when SHA-256 does not match unless verifyHash is false', async () => {
    const content = new Uint8Array(Buffer.from('corrupted bytes', 'utf8'));
    const descriptor = makeDescriptor({
      id: 'ff'.repeat(32),
      fileSha256: new Uint8Array(32).fill(0xff),
    });

    const host = createMediaStubHost(() => Readable.from([Buffer.from(content)]));
    await assert.rejects(downloadMuseMedia(host, descriptor), /SHA-256 mismatch/);

    const unchecked = await downloadMuseMedia(host, descriptor, { verifyHash: false });
    assert.deepEqual(unchecked, content);
  });

  it('rejects before downloading when descriptor.fileLength exceeds maxBytes', async () => {
    let called = false;
    const host = createMediaStubHost(
      () => Readable.from([Buffer.from('short')]),
      () => {
        called = true;
      },
    );
    const descriptor = makeDescriptor({ fileLength: 10_000 });

    await assert.rejects(
      downloadMuseMedia(host, descriptor, { maxBytes: 1_000 }),
      /fileLength \(10000\) exceeds maxBytes limit \(1000\)/,
    );
    assert.equal(called, false);
  });

  it('aborts mid-stream when actual received bytes exceed maxBytes even if fileLength lies', async () => {
    const host = createMediaStubHost(() =>
      Readable.from([Buffer.alloc(60, 0x61), Buffer.alloc(60, 0x62)]),
    );
    const descriptor = makeDescriptor({ fileLength: 50 });

    await assert.rejects(
      downloadMuseMedia(host, descriptor, { maxBytes: 100, verifyHash: false }),
      /exceeded maxBytes limit \(100\)/,
    );
  });

  it('aborts streaming download when AbortSignal triggers', async () => {
    const controller = new AbortController();
    const host = createMediaStubHost(
      () =>
        new Readable({
          read() {
            setTimeout(() => {
              this.push(Buffer.from('chunk-1'));
            }, 30);
          },
        }),
    );
    const descriptor = makeDescriptor();

    const stream = await downloadMuseMediaStream(host, descriptor, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user cancelled')), 5);

    await assert.rejects(async () => {
      for await (const chunk of stream) {
        assert.ok(chunk);
      }
    }, /user cancelled/);
  });

  it('writes verified media to disk and deletes partial file on hash mismatch or size failure', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-muse-media-'));
    try {
      const content = Buffer.from('hello-stream-to-file', 'utf8');
      const sha256 = new Uint8Array(crypto.createHash('sha256').update(content).digest());
      const okPath = path.join(tmpDir, 'ok.bin');
      const okHost = createMediaStubHost(() =>
        Readable.from([content.subarray(0, 6), content.subarray(6)]),
      );

      const res = await downloadMuseMediaToFile(
        okHost,
        makeDescriptor({ fileSha256: sha256 }),
        okPath,
        { maxBytes: 1024 },
      );
      assert.equal(res.bytesWritten, content.length);
      assert.equal(res.sha256, Buffer.from(sha256).toString('hex'));
      assert.deepEqual(await fs.promises.readFile(okPath), content);

      const badHashPath = path.join(tmpDir, 'bad-hash.bin');
      await assert.rejects(
        downloadMuseMediaToFile(
          okHost,
          makeDescriptor({ fileSha256: new Uint8Array(32).fill(0xee) }),
          badHashPath,
        ),
        /SHA-256 mismatch/,
      );
      assert.equal(fs.existsSync(badHashPath), false);

      const overLimitPath = path.join(tmpDir, 'over-limit.bin');
      await assert.rejects(
        downloadMuseMediaToFile(okHost, makeDescriptor(), overLimitPath, {
          maxBytes: 8,
          verifyHash: false,
        }),
        /exceeded maxBytes limit/,
      );
      assert.equal(fs.existsSync(overLimitPath), false);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates outbound media bytes, size limits, blocked executable MIME types, and upload metadata', () => {
    assert.throws(() => validateOutboundMedia(new Uint8Array(), 'image/png'), /must not be empty/);
    assert.throws(
      () => validateOutboundMedia(new Uint8Array(100), 'image/png', 50),
      /exceeds maxBytes limit/,
    );
    assert.throws(
      () => validateOutboundMedia(new Uint8Array(10), 'application/vnd.android.package-archive'),
      /is blocked/,
    );
    assert.throws(
      () => validateOutboundMedia(new Uint8Array(10), 'application/x-sh; charset=utf-8'),
      /is blocked/,
    );
    assert.doesNotThrow(() => validateOutboundMedia(new Uint8Array(10), 'text/plain'));

    const validUpload = {
      mediaUrl: 'https://mmg.whatsapp.net/o1/v/t24/ok',
      directPath: '/o1/v/t24/ok',
      mediaKey: new Uint8Array(32).fill(1),
      fileSha256: new Uint8Array(32).fill(2),
      fileEncSha256: new Uint8Array(32).fill(3),
      fileLength: 10,
      mediaKeyTimestamp: 1700000000,
    };
    assert.doesNotThrow(() => validateMmsUploadResult(validUpload));
    assert.throws(
      () => validateMmsUploadResult({ ...validUpload, directPath: 'invalid-no-slash' }),
      /directPath/,
    );
    assert.throws(
      () => validateMmsUploadResult({ ...validUpload, mediaKey: new Uint8Array(16) }),
      /mediaKey length/,
    );
  });

  it('rejects empty supplied fileSha256 and fails cleanly on premature stream close without deleting existing destination', async () => {
    const content = Buffer.from('hello');
    const host = createMediaStubHost(() => Readable.from([content]));
    await assert.rejects(
      downloadMuseMedia(host, makeDescriptor({ fileSha256: new Uint8Array(0) })),
      /SHA-256 mismatch/,
    );

    const prematureHost = createMediaStubHost(() => {
      const stream = new Readable({ read() {} });
      setTimeout(() => {
        stream.destroy();
      }, 5);
      return stream;
    });
    await assert.rejects(
      downloadMuseMedia(prematureHost, makeDescriptor({ fileSha256: undefined })),
      /closed prematurely/,
    );

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-muse-preserve-'));
    try {
      const existingPath = path.join(tmpDir, 'keep.bin');
      await fs.promises.writeFile(existingPath, 'original-content');
      await assert.rejects(
        downloadMuseMediaToFile(
          host,
          makeDescriptor({ fileSha256: new Uint8Array(32).fill(0xaa) }),
          existingPath,
        ),
        /SHA-256 mismatch/,
      );
      assert.equal(await fs.promises.readFile(existingPath, 'utf8'), 'original-content');
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
