import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import {
  ALL_WA_PATCH_NAMES,
  type BinaryNode,
  type ConnectionState,
  DEF_TAG_PREFIX,
  downloadContentFromMessage,
  encodeSignedDeviceIdentity,
  encryptedStream,
  generateMessageIDV2,
  jidNormalizedUser,
  type MediaType,
  parseAndInjectE2ESessions,
  proto,
  S_WHATSAPP_NET,
  type WASocket,
} from 'baileys';
import type {
  AckWatcher,
  IncomingMsmsgStanza,
  MmsDownloadRequest,
  MmsUploadRequest,
  MmsUploadResult,
  MuseBinaryNode,
  MuseHost,
  MuseSignalCiphertext,
  StanzaAckEvent,
} from './host.js';
import type { WasaRootSecretRecord } from './store.js';
import { parseWasaRootSecretFromSyncActionData } from './syncd.js';

type SyncDRootSecretHandler = (record: WasaRootSecretRecord) => void | Promise<void>;

export interface SyncActionDataDecoderLike {
  decode: typeof proto.SyncActionData.decode;
}

export interface BaileysMuseHostOptions {
  /** Optional `SyncActionData` decoder reference when the socket uses a separate protobuf module instance. */
  syncActionData?: SyncActionDataDecoderLike;
}

interface SyncDInterceptorState {
  handlers: Set<SyncDRootSecretHandler>;
  originalDecode: typeof proto.SyncActionData.decode;
}

const syncDInterceptors = new WeakMap<SyncActionDataDecoderLike, SyncDInterceptorState>();

function invokeSyncDHandler(
  handler: SyncDRootSecretHandler,
  parsed: WasaRootSecretRecord,
): void {
  try {
    void Promise.resolve(handler(parsed)).catch(() => {});
  } catch {
    return;
  }
}

function getOrInstallSyncDInterceptor(target: SyncActionDataDecoderLike): SyncDInterceptorState {
  const existing = syncDInterceptors.get(target);
  if (existing) {
    return existing;
  }
  const orig = target.decode;
  const state: SyncDInterceptorState = {
    handlers: new Set<SyncDRootSecretHandler>(),
    originalDecode: orig,
  };
  syncDInterceptors.set(target, state);

  target.decode = ((reader: unknown, length?: number) => {
    if (reader instanceof Uint8Array) {
      const parsed = parseWasaRootSecretFromSyncActionData(reader);
      if (parsed) {
        for (const handler of [...state.handlers]) {
          invokeSyncDHandler(handler, parsed);
        }
      }
    }
    return orig(reader as Uint8Array, length);
  }) as typeof proto.SyncActionData.decode;

  return state;
}

function uninstallSyncDInterceptorIfIdle(target: SyncActionDataDecoderLike): void {
  const state = syncDInterceptors.get(target);
  if (state && state.handlers.size === 0) {
    target.decode = state.originalDecode;
    syncDInterceptors.delete(target);
  }
}

function getChildNodes(node: BinaryNode): BinaryNode[] {
  return Array.isArray(node.content) ? node.content : [];
}

function toIncomingMsmsgStanza(node: BinaryNode): IncomingMsmsgStanza | null {
  const rawFrom = node.attrs.from ?? '';
  const rawTo = node.attrs.to ?? '';
  const normalizedFrom = rawFrom ? jidNormalizedUser(rawFrom) : '';
  const normalizedTo = rawTo ? jidNormalizedUser(rawTo) : '';
  const botJid = normalizedFrom.endsWith('@bot')
    ? normalizedFrom
    : normalizedTo.endsWith('@bot')
      ? normalizedTo
      : '';
  if (!botJid) {
    return null;
  }

  const children = getChildNodes(node);
  const encNode = children.find((child) => child.tag === 'enc');
  if (!encNode || encNode.attrs.type !== 'msmsg') {
    return null;
  }
  if (!(encNode.content instanceof Uint8Array)) {
    return null;
  }

  const botNode = children.find((child) => child.tag === 'bot');
  const metaNode = children.find((child) => child.tag === 'meta');

  return {
    stanzaId: node.attrs.id ?? '',
    from: botJid,
    editMode: botNode?.attrs.edit ?? '',
    editTargetId: botNode?.attrs.edit_target_id ?? '',
    targetSecretId: metaNode?.attrs.target_id,
    encBytes: new Uint8Array(encNode.content),
  };
}

export function createBaileysMuseHost(
  sock: WASocket,
  options: BaileysMuseHostOptions = {},
): MuseHost {
  const { authState, signalRepository, ws } = sock;
  const syncActionDataTarget: SyncActionDataDecoderLike =
    options.syncActionData ?? proto.SyncActionData;
  let activeResyncCount = 0;

  return {
    ownLid(): string | undefined {
      const lid = authState.creds.me?.lid;
      return lid ? jidNormalizedUser(lid) : undefined;
    },

    ownPn(): string | undefined {
      const pn = authState.creds.me?.id;
      return pn ? jidNormalizedUser(pn) : undefined;
    },

    isConnected(): boolean {
      return sock.getStatus() === 'open' && ws.isOpen;
    },

    generateStanzaId(): string {
      return generateMessageIDV2(authState.creds.me?.id);
    },

    getSignedDeviceIdentity(): Uint8Array | undefined {
      const account = authState.creds.account;
      if (!account) {
        return undefined;
      }
      return encodeSignedDeviceIdentity(account, true);
    },

    async ensureBotSession(botJid: string): Promise<void> {
      const existing = await signalRepository.validateSession(botJid);
      if (existing.exists) {
        return;
      }

      const prekeyResult = await sock.query({
        tag: 'iq',
        attrs: {
          xmlns: 'encrypt',
          type: 'get',
          to: S_WHATSAPP_NET,
        },
        content: [
          {
            tag: 'key',
            attrs: {},
            content: [{ tag: 'user', attrs: { jid: botJid } }],
          },
        ],
      });

      await parseAndInjectE2ESessions(prekeyResult, signalRepository);
    },

    async hasSignalSession(jid: string): Promise<boolean> {
      const result = await signalRepository.validateSession(jid);
      return result.exists;
    },

    async encryptSignal(jid: string, paddedProtoBytes: Uint8Array): Promise<MuseSignalCiphertext> {
      const { type, ciphertext } = await signalRepository.encryptMessage({
        jid,
        data: Buffer.from(paddedProtoBytes),
      });
      return {
        type,
        ciphertext: new Uint8Array(ciphertext),
      };
    },

    async sendNode(node: MuseBinaryNode): Promise<void> {
      await sock.sendNode(node as BinaryNode);
    },

    async query(node: MuseBinaryNode, timeoutMs?: number): Promise<MuseBinaryNode> {
      const result = await sock.query(node as BinaryNode, timeoutMs);
      return result as MuseBinaryNode;
    },

    watchAck(stanzaId: string, timeoutMs = 15_000): AckWatcher {
      const tagEvent = `${DEF_TAG_PREFIX}${stanzaId}`;
      let settleReject: (err: Error) => void = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;

      const promise = new Promise<Record<string, string>>((resolve, reject) => {
        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          ws.off(tagEvent, onTag);
          sock.ev.off('connection.update', onConnectionUpdate);
        };

        const fail = (err: Error): void => {
          cleanup();
          reject(err);
        };
        settleReject = fail;

        const onTag = (node: BinaryNode): void => {
          if (node.tag !== 'ack') {
            return;
          }
          cleanup();
          resolve(node.attrs ?? {});
        };

        const onConnectionUpdate = ({ connection, lastDisconnect }: Partial<ConnectionState>): void => {
          if (connection === 'close') {
            fail(lastDisconnect?.error ?? new Error('Socket disconnected'));
          }
        };

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            fail(
              new DOMException(
                `Timed out waiting for ack ${stanzaId} after ${timeoutMs}ms`,
                'TimeoutError',
              ),
            );
          }, timeoutMs);
        }

        ws.on(tagEvent, onTag);
        sock.ev.on('connection.update', onConnectionUpdate);
      });

      void promise.catch(() => {});

      return {
        promise,
        cancel(): void {
          settleReject(new Error(`Ack watcher cancelled for ${stanzaId}`));
        },
      };
    },

    async resyncAppState(force = true): Promise<void> {
      activeResyncCount += 1;
      try {
        if (force && authState.keys?.set) {
          const resetVersions = Object.fromEntries(
            ALL_WA_PATCH_NAMES.map((name) => [name, null]),
          );
          await authState.keys.set({
            'app-state-sync-version': resetVersions,
          });
        }
        await sock.resyncAppState(ALL_WA_PATCH_NAMES, force);
      } finally {
        activeResyncCount -= 1;
      }
    },

    async downloadMmsStream(request: MmsDownloadRequest): Promise<Readable> {
      return downloadContentFromMessage(
        {
          directPath: request.directPath,
          mediaKey: Buffer.from(request.mediaKey),
          url: request.url,
        },
        request.mediaType,
        request.signal ? { options: { signal: request.signal } } : undefined,
      );
    },

    async downloadMms(request: MmsDownloadRequest): Promise<Uint8Array> {
      const stream = await this.downloadMmsStream(request);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },

    async uploadMms(request: MmsUploadRequest): Promise<MmsUploadResult> {
      const uploadMediaType: MediaType =
        request.mediaType === 'ptt'
          ? 'audio'
          : request.mediaType === 'ptv'
            ? 'video'
            : request.mediaType;
      const encrypted = await encryptedStream(Buffer.from(request.bytes), uploadMediaType);
      try {
        const uploaded = await sock.waUploadToServer(encrypted.encFilePath, {
          fileEncSha256B64: Buffer.from(encrypted.fileEncSha256).toString('base64'),
          mediaType: uploadMediaType,
          timeoutMs: request.timeoutMs,
        });
        return {
          mediaUrl: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mediaKey: new Uint8Array(encrypted.mediaKey),
          fileSha256: new Uint8Array(encrypted.fileSha256),
          fileEncSha256: new Uint8Array(encrypted.fileEncSha256),
          fileLength: encrypted.fileLength,
          mediaKeyTimestamp: Math.floor(Date.now() / 1000),
        };
      } finally {
        await fs.promises.unlink(encrypted.encFilePath).catch(() => {});
        if (encrypted.originalFilePath) {
          await fs.promises.unlink(encrypted.originalFilePath).catch(() => {});
        }
      }
    },

    onMsmsg(handler: (stanza: IncomingMsmsgStanza) => void | Promise<void>): () => void {
      const listener = (node: BinaryNode): void => {
        const stanza = toIncomingMsmsgStanza(node);
        if (!stanza) {
          return;
        }
        try {
          void Promise.resolve(handler(stanza)).catch((err) => {
            sock.onUnexpectedError(
              err instanceof Error ? err : new Error(String(err)),
              'handling msmsg stanza',
            );
          });
        } catch (err) {
          sock.onUnexpectedError(
            err instanceof Error ? err : new Error(String(err)),
            'handling msmsg stanza',
          );
        }
      };

      ws.on('CB:message', listener);
      return () => {
        ws.off('CB:message', listener);
      };
    },

    onSyncDRootSecret(
      handler: SyncDRootSecretHandler,
      onIgnored?: (record: WasaRootSecretRecord) => void,
    ): () => void {
      const state = getOrInstallSyncDInterceptor(syncActionDataTarget);
      const gatedHandler: SyncDRootSecretHandler = (record) => {
        if (activeResyncCount <= 0) {
          try {
            onIgnored?.(record);
          } catch {
            return;
          }
          return;
        }
        return handler(record);
      };
      state.handlers.add(gatedHandler);
      return () => {
        state.handlers.delete(gatedHandler);
        uninstallSyncDInterceptorIfIdle(syncActionDataTarget);
      };
    },

    onReceipt(handler: (receipt: StanzaAckEvent) => void): () => void {
      const listener = (node: BinaryNode): void => {
        const from = node.attrs.from ?? '';
        const recipient = node.attrs.recipient ?? '';
        if (!from.endsWith('@bot') && !recipient.endsWith('@bot')) {
          return;
        }
        handler({
          stanzaId: node.attrs.id ?? '',
          from,
          attrs: node.attrs ?? {},
        });
      };

      ws.on('CB:receipt', listener);
      return () => {
        ws.off('CB:receipt', listener);
      };
    },

    onConnectionChange(handler: (connected: boolean) => void): () => void {
      const listener = ({ connection }: Partial<ConnectionState>): void => {
        if (connection === 'open') {
          handler(true);
        } else if (connection === 'close') {
          handler(false);
        }
      };

      sock.ev.on('connection.update', listener);
      return () => {
        sock.ev.off('connection.update', listener);
      };
    },
  };
}
