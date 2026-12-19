import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MmsUploadResult, MuseHost } from './host.js';
import type { MuseMediaDescriptor } from './wire.js';

export const DEFAULT_MAX_OUTBOUND_MEDIA_BYTES = 32 * 1024 * 1024;

const BLOCKED_EXECUTABLE_MIME_TYPES = new Set([
  'application/vnd.android.package-archive',
  'application/java-archive',
  'application/x-msdownload',
  'application/x-executable',
  'application/x-sh',
]);

/** Validates outbound media bytes and MIME type before uploading to WhatsApp MMS. */
export function validateOutboundMedia(
  bytes: Uint8Array,
  mimetype: string,
  maxBytes: number = DEFAULT_MAX_OUTBOUND_MEDIA_BYTES,
): void {
  if (bytes.length === 0) {
    throw new Error('Outbound media payload must not be empty');
  }
  if (bytes.length > maxBytes) {
    throw new Error(`Outbound media payload (${bytes.length} bytes) exceeds maxBytes limit (${maxBytes})`);
  }
  const normalizedMime = mimetype.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedMime.length === 0) {
    throw new Error('Outbound media mimetype must not be empty');
  }
  if (BLOCKED_EXECUTABLE_MIME_TYPES.has(normalizedMime)) {
    throw new Error(`Outbound media mimetype "${normalizedMime}" is blocked`);
  }
}

/** Validates MMS upload metadata required to construct a valid WASA media protobuf. */
export function validateMmsUploadResult(result: MmsUploadResult): void {
  if (!result.directPath.startsWith('/')) {
    throw new Error(`Invalid MMS upload directPath: "${result.directPath}"`);
  }
  if (result.mediaKey.length !== 32) {
    throw new Error(`Invalid MMS upload mediaKey length: expected 32, got ${result.mediaKey.length}`);
  }
  if (result.fileSha256.length !== 32) {
    throw new Error(`Invalid MMS upload fileSha256 length: expected 32, got ${result.fileSha256.length}`);
  }
  if (result.fileEncSha256.length !== 32) {
    throw new Error(
      `Invalid MMS upload fileEncSha256 length: expected 32, got ${result.fileEncSha256.length}`,
    );
  }
  if (result.fileLength <= 0) {
    throw new Error(`Invalid MMS upload fileLength: ${result.fileLength}`);
  }
}

export interface DownloadMuseMediaStreamOptions {
  /** Rejects before or during download if the payload exceeds this byte limit. */
  maxBytes?: number;
  /** Optional AbortSignal to cancel the download stream. */
  signal?: AbortSignal;
}

export interface DownloadMuseMediaOptions extends DownloadMuseMediaStreamOptions {
  /** Verifies decrypted bytes against `descriptor.fileSha256` when present. Defaults to `true`. */
  verifyHash?: boolean;
}

export interface DownloadMuseMediaFileResult {
  bytesWritten: number;
  sha256: string;
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('Media download aborted', 'AbortError');
}

function assertDownloadPreconditions(
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaStreamOptions,
): void {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal);
  }
  if (
    options.maxBytes !== undefined &&
    descriptor.fileLength !== undefined &&
    descriptor.fileLength > options.maxBytes
  ) {
    throw new Error(
      `MMS media fileLength (${descriptor.fileLength}) exceeds maxBytes limit (${options.maxBytes})`,
    );
  }
}

function verifySha256(actualDigest: Buffer, expected: Uint8Array): void {
  const expectedBuf = Buffer.from(expected);
  if (actualDigest.length !== expectedBuf.length || !crypto.timingSafeEqual(actualDigest, expectedBuf)) {
    throw new Error('Decrypted MMS media SHA-256 mismatch');
  }
}

function safelyDisposeStream(stream: Readable): void {
  stream.on('error', () => {});
  if (!stream.destroyed) {
    stream.destroy();
  }
}

/** Streams decrypted MMS media with optional byte-limit enforcement and AbortSignal cancellation. */
export async function downloadMuseMediaStream(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaStreamOptions = {},
): Promise<Readable> {
  assertDownloadPreconditions(descriptor, options);

  const acquirePromise = host.downloadMmsStream({
    directPath: descriptor.directPath,
    mediaKey: descriptor.mediaKey,
    mediaType: descriptor.mediaType,
    url: descriptor.url,
    signal: options.signal,
  });

  let source: Readable;
  if (options.signal) {
    const signal = options.signal;
    source = await new Promise<Readable>((resolve, reject) => {
      let settled = false;
      const onPreAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        reject(toAbortError(signal));
      };
      signal.addEventListener('abort', onPreAbort, { once: true });
      acquirePromise.then(
        (stream) => {
          signal.removeEventListener('abort', onPreAbort);
          if (settled || signal.aborted) {
            safelyDisposeStream(stream);
            if (!settled) {
              settled = true;
              reject(toAbortError(signal));
            }
            return;
          }
          settled = true;
          resolve(stream);
        },
        (err) => {
          signal.removeEventListener('abort', onPreAbort);
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      );
    });
  } else {
    source = await acquirePromise;
  }

  let receivedBytes = 0;
  const maxBytes = options.maxBytes;

  const limiter = new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buf.length;
      if (maxBytes !== undefined && receivedBytes > maxBytes) {
        const limitErr = new Error(`Downloaded MMS media exceeded maxBytes limit (${maxBytes})`);
        safelyDisposeStream(source);
        callback(limitErr);
        return;
      }
      callback(null, buf);
    },
  });

  const onAbort = (): void => {
    const abortErr = toAbortError(options.signal as AbortSignal);
    safelyDisposeStream(source);
    limiter.destroy(abortErr);
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  const cleanup = (): void => {
    options.signal?.removeEventListener('abort', onAbort);
  };

  source.on('error', (err) => {
    cleanup();
    if (!limiter.destroyed) {
      limiter.destroy(err);
    }
  });

  source.on('close', () => {
    if (!source.readableEnded && !limiter.destroyed) {
      cleanup();
      limiter.destroy(new Error('MMS media stream closed prematurely'));
    }
  });

  limiter.on('close', () => {
    cleanup();
    safelyDisposeStream(source);
  });

  source.pipe(limiter);
  return limiter;
}

/** Downloads and decrypts MMS media into memory with incremental SHA-256 verification and size limits. */
export async function downloadMuseMedia(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaOptions = {},
): Promise<Uint8Array> {
  const stream = await downloadMuseMediaStream(host, descriptor, {
    maxBytes: options.maxBytes,
    signal: options.signal,
  });

  const shouldVerify = (options.verifyHash ?? true) && descriptor.fileSha256 !== undefined;
  const hash = shouldVerify ? crypto.createHash('sha256') : null;
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash?.update(buf);
    chunks.push(buf);
  }

  if (hash && descriptor.fileSha256 !== undefined) {
    verifySha256(hash.digest(), descriptor.fileSha256);
  }

  return new Uint8Array(Buffer.concat(chunks));
}

/** Streams decrypted MMS media to disk, computing SHA-256 incrementally and deleting partial files on failure. */
export async function downloadMuseMediaToFile(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  filePath: string,
  options: DownloadMuseMediaOptions = {},
): Promise<DownloadMuseMediaFileResult> {
  assertDownloadPreconditions(descriptor, options);

  const stream = await downloadMuseMediaStream(host, descriptor, {
    maxBytes: options.maxBytes,
    signal: options.signal,
  });

  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;

  const meter = new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytesWritten += buf.length;
      callback(null, buf);
    },
  });

  const tempPath = `${filePath}.muse-tmp-${crypto.randomUUID()}`;
  const writer = fs.createWriteStream(tempPath, { flags: 'wx' });

  try {
    await pipeline(stream, meter, writer);

    const digest = hash.digest();
    const shouldVerify = (options.verifyHash ?? true) && descriptor.fileSha256 !== undefined;
    if (shouldVerify && descriptor.fileSha256 !== undefined) {
      verifySha256(digest, descriptor.fileSha256);
    }

    await fs.promises.rename(tempPath, filePath);

    return {
      bytesWritten,
      sha256: digest.toString('hex'),
    };
  } catch (err) {
    await fs.promises.unlink(tempPath).catch(() => {});
    throw err;
  }
}
