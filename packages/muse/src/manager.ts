import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { encodeWAMessage, proto, type WASocket } from 'baileys';
import { createBaileysMuseHost, type SyncActionDataDecoderLike } from './baileys-host.js';
import {
  decryptMsmsgPayload,
  encryptWasaMessage,
  selectActiveRootSecret,
} from './crypto.js';
import {
  fetchAiControls,
  fetchAiSubscriptionState,
  fetchContactsMuseStatus,
  fetchGenAiPresets,
  fetchHatchLinkedStatus,
  fetchMetaAiCommands,
  fetchMetaAiVoiceOptions,
  fetchWamoSubscriptionInfo,
  fetchWassBotProfile,
  fetchWassProfiles,
  type AiControlsState,
  type AiSubscriptionState,
  type ContactMuseStatus,
  type ContactMuseStatusInput,
  type HatchLinkedStatus,
  type MetaAiCommand,
  type MetaAiVoiceOption,
  type MuseGraphqlDocIds,
  type WamoSubscriptionInfo,
  type WassBotProfile,
  type WassProductType,
  type WwwGraphqlOptions,
} from './graphql.js';
import type {
  IncomingMsmsgStanza,
  MuseBinaryNode,
  MuseHost,
  StanzaAckEvent,
} from './host.js';
import {
  downloadMuseMedia,
  downloadMuseMediaStream,
  downloadMuseMediaToFile,
  validateMmsUploadResult,
  validateOutboundMedia,
  type DownloadMuseMediaFileResult,
  type DownloadMuseMediaOptions,
  type DownloadMuseMediaStreamOptions,
} from './media.js';
import {
  createMemoryMuseKeyStore,
  type MuseKeyStore,
  type WasaRootSecretRecord,
} from './store.js';
import {
  encodeHatchMetadataRequest,
  parseControlEventMessage,
  parseRichResponseMessage,
  sanitizeLogPayload,
  type MuseActivityUpdatedEvent,
  type MuseAgentStatusEvent,
  type MuseBootstrapEvent,
  type MuseBrowserTaskEvent,
  type MuseGenericControlEvent,
  type MuseHitlApprovalEvent,
  type MuseHitlDecision,
  type MuseIdeasSnapshotEvent,
  type MuseIdentityEvent,
  type MuseMediaDescriptor,
  type MuseNotificationEvent,
  type MuseRichResponse,
} from './wire.js';

export type MuseDropReason =
  | 'no_root_secret'
  | 'no_self_jid'
  | 'decrypt_failed'
  | 'no_payload'
  | 'unknown_control_event'
  | 'parse_failed'
  | 'syncd_outside_resync_window'
  | 'inactive_root_secret_fallback';

export interface MuseDebugEvent {
  reason: MuseDropReason;
  stanzaId?: string;
  from?: string;
  detail?: unknown;
}

export type MuseEditMode = 'first' | 'inner' | 'last' | 'full';

export interface MuseMessageKey {
  id: string;
  remoteJid: string;
  fromMe: boolean;
}

export interface MuseMessage {
  key: MuseMessageKey;
  timestamp: number;
  text: string;
  sections: string[];
  media: MuseMediaDescriptor[];
  sessionId?: string;
  status: 'streaming' | 'final';
}

export type MuseMessageContent =
  | { text: string }
  | {
      image: Uint8Array;
      mimetype?: string;
      caption?: string;
      width?: number;
      height?: number;
    }
  | {
      document: Uint8Array;
      mimetype: string;
      fileName: string;
      caption?: string;
    }
  | {
      audio: Uint8Array;
      mimetype?: string;
      ptt?: boolean;
      seconds?: number;
    }
  | {
      video: Uint8Array;
      mimetype?: string;
      caption?: string;
      seconds?: number;
      gifPlayback?: boolean;
    }
  | {
      sticker: Uint8Array;
      mimetype?: string;
      isAnimated?: boolean;
      width?: number;
      height?: number;
    }
  | {
      ptv: Uint8Array;
      mimetype?: string;
      seconds?: number;
    };

export interface MuseEvEvents {
  'messages.upsert': [payload: { messages: MuseMessage[]; type: 'notify' }];
  'messages.update': [updates: MuseMessage[]];
  'agent.status': [event: MuseAgentStatusEvent];
  'agent.identity': [event: MuseIdentityEvent];
  'connection.update': [update: { connected: boolean }];
}

export interface MuseEventEmitter {
  on<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  once<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  off<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  listenerCount(event: keyof MuseEvEvents): number;
}

class TypedMuseEv extends EventEmitter implements MuseEventEmitter {
  override on<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  emitTyped<K extends keyof MuseEvEvents>(event: K, ...args: MuseEvEvents[K]): boolean {
    return super.emit(event, ...args);
  }
}

export interface MuseIncomingMessage extends MuseRichResponse {
  stanzaId: string;
  botJid: string;
  editMode: MuseEditMode;
  editTargetId: string;
  isFinal: boolean;
}

export interface MuseSentMessage {
  stanzaId: string;
  botJid: string;
  ack: Record<string, string>;
}

export interface MuseSendTextOptions {
  botJid?: string;
  timezone?: string;
  ackTimeoutMs?: number;
  mediaUploadTimeoutMs?: number;
  maxMediaBytes?: number;
  capabilities?: proto.BotCapabilityMetadata.BotCapabilityType[];
  syncOwnDevice?: boolean;
}

export interface MuseAskOptions extends MuseSendTextOptions {
  timeoutMs?: number;
}

export interface MuseRootSecretOptions {
  botJid?: string;
  resyncIfMissing?: boolean;
  timeoutMs?: number;
}

export interface MuseRpcOptions {
  botJid?: string;
  timeoutMs?: number;
  ackTimeoutMs?: number;
  acceptsGzip?: boolean;
}

export interface MuseRpcResult {
  method: string;
  status: string;
  body?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  requestId: string;
}

export interface MuseDecideApprovalParams {
  approvalId: string;
  decision: MuseHitlDecision;
  alwaysScope?: string;
  credentialId?: string;
}

export interface MuseSelectPaymentParams {
  approvalId: string;
  paymentId: string;
}

export interface MuseManagerOptions {
  store?: MuseKeyStore;
  botJid?: string;
  timezone?: string;
  docIds?: Partial<MuseGraphqlDocIds>;
  fetch?: typeof globalThis.fetch;
  /** Optional `SyncActionData` decoder reference when the socket uses a separate protobuf module instance. */
  syncActionData?: SyncActionDataDecoderLike;
}

export interface MuseManagerEvents {
  ready: [record: WasaRootSecretRecord];
  identity: [event: MuseIdentityEvent];
  status: [event: MuseAgentStatusEvent];
  bootstrap: [event: MuseBootstrapEvent];
  hitl: [event: MuseHitlApprovalEvent];
  notification: [event: MuseNotificationEvent];
  activity: [event: MuseActivityUpdatedEvent];
  browserTask: [event: MuseBrowserTaskEvent];
  ideas: [event: MuseIdeasSnapshotEvent];
  event: [event: MuseGenericControlEvent];
  stream: [message: MuseIncomingMessage];
  message: [message: MuseIncomingMessage];
  receipt: [receipt: StanzaAckEvent];
  debug: [info: MuseDebugEvent];
  error: [error: Error];
}

const DEFAULT_ROOT_SECRET_KEY = 'default';
const DEFAULT_CAPABILITIES: proto.BotCapabilityMetadata.BotCapabilityType[] = [
  proto.BotCapabilityMetadata.BotCapabilityType.PROGRESS_INDICATOR,
  proto.BotCapabilityMetadata.BotCapabilityType.RICH_RESPONSE_UNIFIED_RESPONSE,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_NOTIFICATION_METADATA_EVENT_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_CONNECTOR_ACTION_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_SECURE_CREDENTIAL_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_BROWSER_TASK_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_ARTIFACT_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.AI_MUSE_JARVIS_SCHEMA_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.AI_MUSE_JARVIS_EXTENDED_CARDS_ENABLED,
];

function normalizeEditMode(raw: string): MuseEditMode {
  if (raw === 'first' || raw === 'inner' || raw === 'last' || raw === 'full') {
    return raw;
  }
  return 'full';
}

function toMuseMessage(incoming: MuseIncomingMessage): MuseMessage {
  return {
    key: {
      id: incoming.stanzaId,
      remoteJid: incoming.botJid,
      fromMe: false,
    },
    timestamp: Math.floor(Date.now() / 1000),
    text: incoming.text,
    sections: incoming.sections,
    media: incoming.media,
    sessionId: incoming.sessionId,
    status: incoming.isFinal ? 'final' : 'streaming',
  };
}

function isMuseHost(value: WASocket | MuseHost): value is MuseHost {
  return (
    typeof (value as MuseHost).onMsmsg === 'function' &&
    typeof (value as MuseHost).ensureBotSession === 'function'
  );
}

export class MuseManager extends EventEmitter {
  private readonly host: MuseHost;
  private readonly store: MuseKeyStore;
  private readonly defaultBotJid?: string;
  private readonly defaultTimezone: string;
  private readonly defaultGraphqlOptions: WwwGraphqlOptions;
  private readonly disposers: Array<() => void> = [];
  private readonly pendingWaiters = new Set<(err: Error) => void>();
  private readonly rootWaiters = new Set<(err: Error) => void>();
  private readonly messageWaiters = new Set<(msg: MuseIncomingMessage) => void>();
  private readonly streamWaiters = new Set<(msg: MuseIncomingMessage) => void>();
  private readonly identityWaiters = new Set<(evt: MuseIdentityEvent, botJid: string) => void>();
  private readonly rpcWaiters = new Map<string, (res: MuseRpcResult) => void>();
  private readonly askQueues = new Map<string, Promise<void>>();
  private readonly typedEv = new TypedMuseEv();
  private cachedRootSecret: WasaRootSecretRecord | null = null;
  private destroyed = false;

  /** Typed event emitter (`messages.upsert`, `messages.update`, `agent.status`, `agent.identity`, `connection.update`). */
  public readonly ev: MuseEventEmitter;

  constructor(host: MuseHost, options: MuseManagerOptions = {}) {
    super();
    this.host = host;
    this.ev = this.typedEv;
    this.store = options.store ?? createMemoryMuseKeyStore();
    this.defaultBotJid = options.botJid;
    this.defaultTimezone =
      options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
    this.defaultGraphqlOptions = {
      docIds: options.docIds,
      fetch: options.fetch,
    };

    this.disposers.push(
      this.host.onSyncDRootSecret(
        (record) => this.handleRootSecret(record),
        (ignored) => {
          this.emitDebug('syncd_outside_resync_window', { from: ignored.botJid }, () => ({
            botJid: ignored.botJid,
            entries: ignored.entries.length,
          }));
        },
      ),
      this.host.onMsmsg((stanza) => this.handleIncomingMsmsg(stanza)),
      this.host.onReceipt((receipt) => {
        this.emit('receipt', receipt);
      }),
      this.host.onConnectionChange((connected) => {
        this.typedEv.emitTyped('connection.update', { connected });
        if (!connected) {
          this.rejectPendingWaiters(new Error('Socket disconnected'));
        }
      }),
    );
  }

  override on<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new Error('MuseManager has been destroyed');
    }
  }

  private rejectPendingWaiters(err: Error): void {
    for (const reject of this.pendingWaiters) {
      reject(err);
    }
    this.pendingWaiters.clear();
  }

  private getAccountNamespace(): string {
    return this.host.ownLid() ?? this.host.ownPn() ?? DEFAULT_ROOT_SECRET_KEY;
  }

  private async handleRootSecret(record: WasaRootSecretRecord): Promise<void> {
    if (!selectActiveRootSecret(record)) {
      return;
    }
    const ns = this.getAccountNamespace();
    const updates: Record<string, WasaRootSecretRecord> =
      ns === DEFAULT_ROOT_SECRET_KEY
        ? {
            [DEFAULT_ROOT_SECRET_KEY]: record,
            [record.botJid]: record,
          }
        : {
            [ns]: record,
            [`${ns}:${record.botJid}`]: record,
          };

    try {
      await this.store.set({
        'wasa-root-secret': updates,
      });
    } catch (err) {
      const writeErr = err instanceof Error ? err : new Error(String(err));
      for (const fail of [...this.rootWaiters]) {
        fail(writeErr);
      }
      this.emit('error', writeErr);
      return;
    }
    this.cachedRootSecret = record;
    this.emit('ready', record);
  }

  private async resolveRootSecretRecord(botJid?: string): Promise<WasaRootSecretRecord | null> {
    if (
      this.cachedRootSecret &&
      selectActiveRootSecret(this.cachedRootSecret) &&
      (!botJid || this.cachedRootSecret.botJid === botJid)
    ) {
      return this.cachedRootSecret;
    }

    const ns = this.getAccountNamespace();
    const keys: string[] = [];
    if (ns !== DEFAULT_ROOT_SECRET_KEY) {
      if (botJid) {
        keys.push(`${ns}:${botJid}`);
      }
      keys.push(ns);
    }
    if (botJid) {
      keys.push(botJid);
    }
    keys.push(DEFAULT_ROOT_SECRET_KEY);

    const stored = await this.store.get('wasa-root-secret', keys);
    let found: WasaRootSecretRecord | null = null;
    for (const key of keys) {
      const candidate = stored[key];
      if (
        candidate &&
        selectActiveRootSecret(candidate) &&
        (!botJid || candidate.botJid === botJid)
      ) {
        found = candidate;
        break;
      }
    }

    if (found) {
      this.cachedRootSecret = found;
    }
    return found;
  }

  private emitDebug(
    reason: MuseDropReason,
    meta: { stanzaId?: string; from?: string },
    getDetail?: () => unknown,
  ): void {
    if (this.listenerCount('debug') === 0) {
      return;
    }
    const detail = getDetail ? sanitizeLogPayload(getDetail()) : undefined;
    this.emit('debug', {
      reason,
      stanzaId: meta.stanzaId,
      from: meta.from,
      detail,
    });
  }

  private async handleIncomingMsmsg(stanza: IncomingMsmsgStanza): Promise<void> {
    try {
      const meta = { stanzaId: stanza.stanzaId, from: stanza.from };
      const record = await this.resolveRootSecretRecord(stanza.from);
      if (!record) {
        this.emitDebug('no_root_secret', meta);
        return;
      }
      const matchedById = stanza.targetSecretId
        ? record.entries.find(
            (entry) => entry.id === stanza.targetSecretId && entry.secret.length === 32,
          )
        : undefined;
      const active = matchedById ?? selectActiveRootSecret(record);
      if (!active) {
        this.emitDebug('no_root_secret', meta, () => ({ entries: record.entries.length }));
        return;
      }
      if (!matchedById && active.status !== 1) {
        this.emitDebug('inactive_root_secret_fallback', meta, () => ({
          entryId: active.id,
          status: active.status,
        }));
      }

      const selfJids = [this.host.ownLid(), this.host.ownPn()].filter(
        (jid): jid is string => Boolean(jid),
      );
      if (selfJids.length === 0) {
        this.emitDebug('no_self_jid', meta);
        return;
      }

      const decrypted = decryptMsmsgPayload({
        rootSecret: active.secret,
        stanzaId: stanza.stanzaId,
        editTargetId: stanza.editTargetId || undefined,
        botJid: record.botJid,
        selfJids,
        encBytes: stanza.encBytes,
      });
      if (!decrypted) {
        this.emitDebug('decrypt_failed', meta, () => ({
          editMode: stanza.editMode,
          editTargetId: stanza.editTargetId,
          encLength: stanza.encBytes.length,
        }));
        return;
      }

      let decoded: proto.Message;
      try {
        decoded = proto.Message.decode(decrypted.plaintext);
      } catch (err) {
        this.emitDebug('parse_failed', meta, () => ({
          error: err instanceof Error ? err.message : String(err),
          plaintextLength: decrypted.plaintext.length,
        }));
        return;
      }

      const controlEvent = parseControlEventMessage(decoded);
      if (controlEvent) {
        if (controlEvent.kind === 'agent.status') {
          this.typedEv.emitTyped('agent.status', controlEvent);
          this.emit('status', controlEvent);
        } else if (controlEvent.kind === 'identity.updated') {
          for (const waiter of [...this.identityWaiters]) {
            waiter(controlEvent, stanza.from);
          }
          this.typedEv.emitTyped('agent.identity', controlEvent);
          this.emit('identity', controlEvent);
        } else if (controlEvent.kind === 'channel.bootstrap') {
          if (controlEvent.requestId) {
            const waiter = this.rpcWaiters.get(controlEvent.requestId);
            if (waiter) {
              waiter({
                method: 'channel.bootstrap',
                status: controlEvent.status,
                body: controlEvent.body ?? { accepted: controlEvent.accepted },
                errorCode: controlEvent.errorCode,
                errorMessage: controlEvent.errorMessage,
                requestId: controlEvent.requestId,
              });
            }
          }
          this.emit('bootstrap', controlEvent);
        } else if (controlEvent.kind === 'rpc.response') {
          if (controlEvent.requestId) {
            const waiter = this.rpcWaiters.get(controlEvent.requestId);
            if (waiter) {
              waiter({
                method: controlEvent.method,
                status: controlEvent.status,
                body: controlEvent.body,
                errorCode: controlEvent.errorCode,
                errorMessage: controlEvent.errorMessage,
                requestId: controlEvent.requestId,
              });
            }
          }
        } else if (controlEvent.kind === 'hitl.approval_record') {
          this.emit('hitl', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'hitl.approval_record',
            payload: controlEvent.raw,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'notification') {
          this.emit('notification', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'notification',
            payload: controlEvent.raw,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'activity.updated') {
          this.emit('activity', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'activity.updated',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'browser_task.presentation') {
          this.emit('browserTask', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'browser_task.presentation',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'ideas.snapshot') {
          this.emit('ideas', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'ideas.snapshot',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'event') {
          this.emit('event', controlEvent);
        } else {
          this.emitDebug('unknown_control_event', meta, () => controlEvent.raw);
        }
        return;
      }

      const rich = parseRichResponseMessage(decoded);
      if (!rich) {
        this.emitDebug('no_payload', meta, () => ({
          keys: Object.keys(proto.Message.toObject(decoded)),
        }));
        return;
      }

      const editMode = normalizeEditMode(stanza.editMode);
      const isFinal = editMode === 'last' || editMode === 'full';
      const incoming: MuseIncomingMessage = {
        ...rich,
        stanzaId: stanza.stanzaId,
        botJid: stanza.from,
        editMode,
        editTargetId: stanza.editTargetId,
        isFinal,
      };
      const museMessage = toMuseMessage(incoming);

      if (isFinal) {
        for (const waiter of [...this.messageWaiters]) {
          waiter(incoming);
        }
        this.typedEv.emitTyped('messages.upsert', { messages: [museMessage], type: 'notify' });
        this.emit('message', incoming);
      } else {
        for (const waiter of [...this.streamWaiters]) {
          waiter(incoming);
        }
        this.typedEv.emitTyped('messages.update', [museMessage]);
        this.emit('stream', incoming);
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  async getRootSecret(options: MuseRootSecretOptions = {}): Promise<WasaRootSecretRecord> {
    this.assertNotDestroyed();
    const targetBotJid = options.botJid ?? this.defaultBotJid;
    const existing = await this.resolveRootSecretRecord(targetBotJid);
    if (existing) {
      return existing;
    }

    if (options.resyncIfMissing === false) {
      throw new Error('No WASA root_secret available in store');
    }

    const timeoutMs = options.timeoutMs ?? 15_000;
    let cancelWait!: (err: Error) => void;
    const waitPromise = new Promise<WasaRootSecretRecord>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.rootWaiters.delete(fail);
        this.off('ready', onReady);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelWait = fail;

      const onReady = (record: WasaRootSecretRecord): void => {
        if (targetBotJid && record.botJid !== targetBotJid) {
          return;
        }
        cleanup();
        resolve(record);
      };

      this.pendingWaiters.add(fail);
      this.rootWaiters.add(fail);
      this.on('ready', onReady);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for SyncD wasa_root_secret after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void waitPromise.catch(() => {});

    const resyncPromise = Promise.resolve()
      .then(() => this.host.resyncAppState(true))
      .catch((err) => {
        const resyncErr = err instanceof Error ? err : new Error(String(err));
        cancelWait(resyncErr);
        throw resyncErr;
      });
    void resyncPromise.catch(() => {});

    return waitPromise;
  }

  private mergeGraphqlOptions(options: WwwGraphqlOptions = {}): WwwGraphqlOptions {
    return {
      ...this.defaultGraphqlOptions,
      ...options,
      docIds: {
        ...this.defaultGraphqlOptions.docIds,
        ...options.docIds,
      },
    };
  }

  async getLinkedStatus(options: WwwGraphqlOptions = {}): Promise<HatchLinkedStatus> {
    this.assertNotDestroyed();
    return fetchHatchLinkedStatus(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiSubscriptionState(options: WwwGraphqlOptions = {}): Promise<AiSubscriptionState> {
    this.assertNotDestroyed();
    return fetchAiSubscriptionState(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async listWassProfiles(
    product?: WassProductType,
    options: WwwGraphqlOptions = {},
  ): Promise<WassBotProfile[]> {
    this.assertNotDestroyed();
    return fetchWassProfiles(this.host, this.store, product, this.mergeGraphqlOptions(options));
  }

  async getWassBotProfile(
    botFbid: string,
    groupJid?: string,
    options: WwwGraphqlOptions = {},
  ): Promise<WassBotProfile | null> {
    this.assertNotDestroyed();
    return fetchWassBotProfile(
      this.host,
      this.store,
      botFbid,
      groupJid,
      this.mergeGraphqlOptions(options),
    );
  }

  async getContactsMuseStatus(
    contacts: ContactMuseStatusInput[],
    options: WwwGraphqlOptions = {},
  ): Promise<ContactMuseStatus[]> {
    this.assertNotDestroyed();
    return fetchContactsMuseStatus(
      this.host,
      this.store,
      contacts,
      this.mergeGraphqlOptions(options),
    );
  }

  async getVoiceOptions(options: WwwGraphqlOptions = {}): Promise<MetaAiVoiceOption[]> {
    this.assertNotDestroyed();
    return fetchMetaAiVoiceOptions(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiCommands(options: WwwGraphqlOptions = {}): Promise<MetaAiCommand[]> {
    this.assertNotDestroyed();
    return fetchMetaAiCommands(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiControls(options: WwwGraphqlOptions = {}): Promise<AiControlsState> {
    this.assertNotDestroyed();
    return fetchAiControls(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getWamoSubscriptionInfo(options: WwwGraphqlOptions = {}): Promise<WamoSubscriptionInfo> {
    this.assertNotDestroyed();
    return fetchWamoSubscriptionInfo(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getGenAiPresets(options: WwwGraphqlOptions = {}): Promise<Record<string, unknown>> {
    this.assertNotDestroyed();
    return fetchGenAiPresets(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  private async buildOutboundPayload(
    content: MuseMessageContent,
    options: MuseSendTextOptions,
  ): Promise<{
    messageFields: proto.IMessage;
    stanzaType: 'text' | 'media';
    encMediaType?: string;
  }> {
    if ('text' in content) {
      return {
        messageFields: { conversation: content.text },
        stanzaType: 'text',
      };
    }

    if ('image' in content) {
      const mimetype = content.mimetype ?? 'image/jpeg';
      validateOutboundMedia(content.image, mimetype, options.maxMediaBytes);
      const uploaded = await this.host.uploadMms({
        bytes: content.image,
        mediaType: 'image',
        timeoutMs: options.mediaUploadTimeoutMs,
      });
      validateMmsUploadResult(uploaded);
      return {
        messageFields: {
          imageMessage: {
            url: uploaded.mediaUrl,
            directPath: uploaded.directPath,
            mimetype,
            caption: content.caption,
            width: content.width,
            height: content.height,
            fileSha256: uploaded.fileSha256,
            fileEncSha256: uploaded.fileEncSha256,
            fileLength: uploaded.fileLength,
            mediaKey: uploaded.mediaKey,
            mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
          },
        },
        stanzaType: 'media',
        encMediaType: 'image',
      };
    }

    if ('document' in content) {
      validateOutboundMedia(content.document, content.mimetype, options.maxMediaBytes);
      const uploaded = await this.host.uploadMms({
        bytes: content.document,
        mediaType: 'document',
        timeoutMs: options.mediaUploadTimeoutMs,
      });
      validateMmsUploadResult(uploaded);
      return {
        messageFields: {
          documentMessage: {
            url: uploaded.mediaUrl,
            directPath: uploaded.directPath,
            mimetype: content.mimetype,
            fileName: content.fileName,
            title: content.fileName,
            caption: content.caption,
            fileSha256: uploaded.fileSha256,
            fileEncSha256: uploaded.fileEncSha256,
            fileLength: uploaded.fileLength,
            mediaKey: uploaded.mediaKey,
            mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
          },
        },
        stanzaType: 'media',
        encMediaType: 'document',
      };
    }

    if ('audio' in content) {
      const isPtt = Boolean(content.ptt);
      const mimetype = content.mimetype ?? (isPtt ? 'audio/ogg; codecs=opus' : 'audio/mpeg');
      const mediaType = isPtt ? 'ptt' : 'audio';
      validateOutboundMedia(content.audio, mimetype, options.maxMediaBytes);
      const uploaded = await this.host.uploadMms({
        bytes: content.audio,
        mediaType,
        timeoutMs: options.mediaUploadTimeoutMs,
      });
      validateMmsUploadResult(uploaded);
      return {
        messageFields: {
          audioMessage: {
            url: uploaded.mediaUrl,
            directPath: uploaded.directPath,
            mimetype,
            ptt: isPtt,
            seconds: content.seconds,
            fileSha256: uploaded.fileSha256,
            fileEncSha256: uploaded.fileEncSha256,
            fileLength: uploaded.fileLength,
            mediaKey: uploaded.mediaKey,
            mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
          },
        },
        stanzaType: 'media',
        encMediaType: mediaType,
      };
    }

    if ('sticker' in content) {
      const mimetype = content.mimetype ?? 'image/webp';
      validateOutboundMedia(content.sticker, mimetype, options.maxMediaBytes);
      const uploaded = await this.host.uploadMms({
        bytes: content.sticker,
        mediaType: 'sticker',
        timeoutMs: options.mediaUploadTimeoutMs,
      });
      validateMmsUploadResult(uploaded);
      return {
        messageFields: {
          stickerMessage: {
            url: uploaded.mediaUrl,
            directPath: uploaded.directPath,
            mimetype,
            isAnimated: content.isAnimated,
            width: content.width,
            height: content.height,
            fileSha256: uploaded.fileSha256,
            fileEncSha256: uploaded.fileEncSha256,
            fileLength: uploaded.fileLength,
            mediaKey: uploaded.mediaKey,
            mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
          },
        },
        stanzaType: 'media',
        encMediaType: 'sticker',
      };
    }

    if ('ptv' in content) {
      const mimetype = content.mimetype ?? 'video/mp4';
      validateOutboundMedia(content.ptv, mimetype, options.maxMediaBytes);
      const uploaded = await this.host.uploadMms({
        bytes: content.ptv,
        mediaType: 'ptv',
        timeoutMs: options.mediaUploadTimeoutMs,
      });
      validateMmsUploadResult(uploaded);
      return {
        messageFields: {
          ptvMessage: {
            url: uploaded.mediaUrl,
            directPath: uploaded.directPath,
            mimetype,
            seconds: content.seconds,
            fileSha256: uploaded.fileSha256,
            fileEncSha256: uploaded.fileEncSha256,
            fileLength: uploaded.fileLength,
            mediaKey: uploaded.mediaKey,
            mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
          },
        },
        stanzaType: 'media',
        encMediaType: 'ptv',
      };
    }

    const mimetype = content.mimetype ?? 'video/mp4';
    validateOutboundMedia(content.video, mimetype, options.maxMediaBytes);
    const uploaded = await this.host.uploadMms({
      bytes: content.video,
      mediaType: 'video',
      timeoutMs: options.mediaUploadTimeoutMs,
    });
    validateMmsUploadResult(uploaded);
    return {
      messageFields: {
        videoMessage: {
          url: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mimetype,
          caption: content.caption,
          seconds: content.seconds,
          gifPlayback: content.gifPlayback,
          fileSha256: uploaded.fileSha256,
          fileEncSha256: uploaded.fileEncSha256,
          fileLength: uploaded.fileLength,
          mediaKey: uploaded.mediaKey,
          mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
        },
      },
      stanzaType: 'media',
      encMediaType: 'video',
    };
  }

  async sendMessage(
    content: MuseMessageContent,
    options: MuseSendTextOptions = {},
  ): Promise<MuseSentMessage> {
    this.assertNotDestroyed();

    const record = await this.getRootSecret({ botJid: options.botJid ?? this.defaultBotJid });
    const active = selectActiveRootSecret(record);
    if (!active) {
      throw new Error('WASA root_secret record has no valid 32-byte entry');
    }

    const botJid = options.botJid ?? record.botJid;
    const selfLid = this.host.ownLid();
    const selfPn = this.host.ownPn();
    const senderJid = selfLid ?? selfPn;
    if (!senderJid) {
      throw new Error('Missing own LID or PN JID on host');
    }

    await this.host.ensureBotSession(botJid);
    const { messageFields, stanzaType, encMediaType } = await this.buildOutboundPayload(
      content,
      options,
    );

    const stanzaId = this.host.generateStanzaId();
    const innerProto = proto.Message.encode({
      ...messageFields,
      messageContextInfo: {
        messageSecret: crypto.randomBytes(32),
        botMetadata: {
          timezone: options.timezone ?? this.defaultTimezone,
          capabilityMetadata: {
            capabilities: options.capabilities ?? DEFAULT_CAPABILITIES,
          },
        },
      },
    }).finish();

    const { encIv, encPayload } = encryptWasaMessage({
      rootSecret: active.secret,
      stanzaId,
      senderLidJid: senderJid,
      botJid,
      plaintext: innerProto,
    });

    const botOuterPadded = encodeWAMessage({
      secretEncryptedMessage: {
        targetMessageKey: {
          remoteJid: botJid,
          fromMe: true,
          id: active.id,
        },
        encPayload,
        encIv,
      },
    });

    const botEnc = await this.host.encryptSignal(botJid, botOuterPadded);
    const botEncAttrs: Record<string, string> = { v: '2', type: botEnc.type };
    if (encMediaType) {
      botEncAttrs.mediatype = encMediaType;
    }
    const participants: MuseBinaryNode[] = [
      {
        tag: 'to',
        attrs: { jid: botJid },
        content: [{ tag: 'enc', attrs: botEncAttrs, content: botEnc.ciphertext }],
      },
    ];

    let includeDeviceIdentity = botEnc.type === 'pkmsg';

    if (options.syncOwnDevice !== false) {
      let ownPrimaryJid: string | null = null;
      for (const candidate of [selfLid, selfPn].filter((jid): jid is string => Boolean(jid))) {
        if (await this.host.hasSignalSession(candidate)) {
          ownPrimaryJid = candidate;
          break;
        }
      }

      if (ownPrimaryJid) {
        const dsmPadded = encodeWAMessage({
          deviceSentMessage: {
            destinationJid: botJid,
            message: messageFields,
          },
        });
        const ownEnc = await this.host.encryptSignal(ownPrimaryJid, dsmPadded);
        if (ownEnc.type === 'pkmsg') {
          includeDeviceIdentity = true;
        }
        const ownEncAttrs: Record<string, string> = { v: '2', type: ownEnc.type };
        if (encMediaType) {
          ownEncAttrs.mediatype = encMediaType;
        }
        participants.push({
          tag: 'to',
          attrs: { jid: ownPrimaryJid },
          content: [{ tag: 'enc', attrs: ownEncAttrs, content: ownEnc.ciphertext }],
        });
      }
    }

    const stanzaContent: MuseBinaryNode[] = [
      {
        tag: 'participants',
        attrs: {},
        content: participants,
      },
    ];

    if (includeDeviceIdentity) {
      const identity = this.host.getSignedDeviceIdentity();
      if (!identity) {
        throw new Error('Missing signed device identity for pkmsg stanza');
      }
      stanzaContent.push({
        tag: 'device-identity',
        attrs: {},
        content: identity,
      });
    }

    this.assertNotDestroyed();
    const ackWatcher = this.host.watchAck(stanzaId, options.ackTimeoutMs ?? 15_000);
    try {
      await this.host.sendNode({
        tag: 'message',
        attrs: {
          id: stanzaId,
          to: botJid,
          type: stanzaType,
        },
        content: stanzaContent,
      });
      const ack = await ackWatcher.promise;
      if (ack.error) {
        throw new Error(`Muse stanza ${stanzaId} rejected by server (error=${ack.error})`);
      }
      return { stanzaId, botJid, ack };
    } catch (err) {
      ackWatcher.cancel();
      throw err;
    }
  }

  /** Alias for `sendMessage({ text }, options)`. */
  async sendText(text: string, options: MuseSendTextOptions = {}): Promise<MuseSentMessage> {
    return this.sendMessage({ text }, options);
  }

  private async runSingleAsk(
    content: MuseMessageContent,
    options: MuseAskOptions,
  ): Promise<MuseIncomingMessage> {
    this.assertNotDestroyed();
    const timeoutMs = options.timeoutMs ?? 60_000;
    const expectedBotJid = options.botJid ?? this.defaultBotJid;

    let cancel!: (err: Error) => void;
    const replyPromise = new Promise<MuseIncomingMessage>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.messageWaiters.delete(onMessage);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancel = fail;

      const onMessage = (msg: MuseIncomingMessage): void => {
        if (expectedBotJid && msg.botJid !== expectedBotJid) {
          return;
        }
        if (msg.eventName === 'delta.presentation') {
          return;
        }
        cleanup();
        resolve(msg);
      };

      this.pendingWaiters.add(fail);
      this.messageWaiters.add(onMessage);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Muse reply after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void replyPromise.catch(() => {});

    try {
      await this.sendMessage(content, options);
    } catch (err) {
      cancel(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return replyPromise;
  }

  async ask(
    prompt: string | MuseMessageContent,
    options: MuseAskOptions = {},
  ): Promise<MuseIncomingMessage> {
    this.assertNotDestroyed();
    const content: MuseMessageContent = typeof prompt === 'string' ? { text: prompt } : prompt;
    const resolvedBotJid =
      options.botJid ?? this.defaultBotJid ?? (await this.resolveRootSecretRecord())?.botJid;
    const effectiveOptions: MuseAskOptions = resolvedBotJid
      ? { ...options, botJid: resolvedBotJid }
      : options;
    const queueKey = resolvedBotJid ?? DEFAULT_ROOT_SECRET_KEY;
    const previous = this.askQueues.get(queueKey) ?? Promise.resolve();

    let releaseQueue!: () => void;
    const currentTurn = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const nextQueue = previous.then(() => currentTurn);
    this.askQueues.set(queueKey, nextQueue);

    const waitForTurn = new Promise<void>((resolve, reject) => {
      const fail = (err: Error): void => {
        this.pendingWaiters.delete(fail);
        reject(err);
      };
      this.pendingWaiters.add(fail);
      void previous.then(() => {
        this.pendingWaiters.delete(fail);
        resolve();
      });
    });

    try {
      await waitForTurn;
      return await this.runSingleAsk(content, effectiveOptions);
    } finally {
      releaseQueue();
      if (this.askQueues.get(queueKey) === nextQueue) {
        this.askQueues.delete(queueKey);
      }
    }
  }

  /**
   * Sends a prompt and yields each cumulative streaming update (`status: 'streaming'`)
   * followed by the final reply (`status: 'final'`). Serialized per `botJid`.
   */
  async *askStream(
    prompt: string | MuseMessageContent,
    options: MuseAskOptions = {},
  ): AsyncIterable<MuseMessage> {
    this.assertNotDestroyed();
    const content: MuseMessageContent = typeof prompt === 'string' ? { text: prompt } : prompt;
    const resolvedBotJid =
      options.botJid ?? this.defaultBotJid ?? (await this.resolveRootSecretRecord())?.botJid;
    const effectiveOptions: MuseAskOptions = resolvedBotJid
      ? { ...options, botJid: resolvedBotJid }
      : options;
    const queueKey = resolvedBotJid ?? DEFAULT_ROOT_SECRET_KEY;
    const previous = this.askQueues.get(queueKey) ?? Promise.resolve();

    let releaseQueue!: () => void;
    const currentTurn = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const nextQueue = previous.then(() => currentTurn);
    this.askQueues.set(queueKey, nextQueue);

    let turnReleased = false;
    const releaseTurnOnce = (): void => {
      if (turnReleased) {
        return;
      }
      turnReleased = true;
      releaseQueue();
      if (this.askQueues.get(queueKey) === nextQueue) {
        this.askQueues.delete(queueKey);
      }
    };

    const waitForTurn = new Promise<void>((resolve, reject) => {
      const fail = (err: Error): void => {
        this.pendingWaiters.delete(fail);
        reject(err);
      };
      this.pendingWaiters.add(fail);
      void previous.then(() => {
        this.pendingWaiters.delete(fail);
        resolve();
      });
    });

    try {
      await waitForTurn;
      this.assertNotDestroyed();

      const timeoutMs = effectiveOptions.timeoutMs ?? 60_000;
      const expectedBotJid = effectiveOptions.botJid ?? this.defaultBotJid;

      const buffered: MuseMessage[] = [];
      let done = false;
      let sendSettled = false;
      let streamError: Error | null = null;
      let notify: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastText = '';
      const seenMedia = new Map<string, MuseMediaDescriptor>();

      const wake = (): void => {
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      };

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.messageWaiters.delete(onIncoming);
        this.streamWaiters.delete(onIncoming);
      };

      const fail = (err: Error): void => {
        if (done || streamError) {
          return;
        }
        streamError = err;
        cleanup();
        if (sendSettled) {
          releaseTurnOnce();
        }
        wake();
      };

      const onIncoming = (incoming: MuseIncomingMessage): void => {
        if (expectedBotJid && incoming.botJid !== expectedBotJid) {
          return;
        }
        const isTerminal = incoming.isFinal && incoming.eventName !== 'delta.presentation';
        if (incoming.text.length > 0) {
          lastText = incoming.text;
        }
        for (const item of incoming.media) {
          if (!seenMedia.has(item.id)) {
            seenMedia.set(item.id, item);
          }
        }
        const msg = toMuseMessage(incoming);
        msg.text = lastText;
        msg.media = [...seenMedia.values()];
        if (!isTerminal) {
          msg.status = 'streaming';
        }
        buffered.push(msg);

        if (isTerminal) {
          done = true;
          cleanup();
          if (sendSettled) {
            releaseTurnOnce();
          }
        }
        wake();
      };

      this.pendingWaiters.add(fail);
      this.messageWaiters.add(onIncoming);
      this.streamWaiters.add(onIncoming);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Muse reply after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);

      try {
        await this.sendMessage(content, effectiveOptions);
        sendSettled = true;
        if (done || streamError) {
          releaseTurnOnce();
        }
      } catch (err) {
        sendSettled = true;
        fail(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }

      try {
        while (true) {
          while (buffered.length > 0) {
            const next = buffered.shift();
            if (next) {
              yield next;
            }
          }
          if (streamError) {
            throw streamError;
          }
          if (done) {
            break;
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      } finally {
        cleanup();
      }
    } finally {
      releaseTurnOnce();
    }
  }

  /**
   * Sends a WASA-encrypted `hatchMetadataSync` RPC (`ProtocolMessage` type 35) to `@bot`
   * and awaits the correlated `type: "res"` response matched by `requestId`.
   */
  async requestMetadata(
    method: string,
    params?: Record<string, unknown>,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    this.assertNotDestroyed();
    const requestBytes = encodeHatchMetadataRequest(method, params, options.acceptsGzip ?? true);

    const record = await this.getRootSecret({ botJid: options.botJid ?? this.defaultBotJid });
    const active = selectActiveRootSecret(record);
    if (!active) {
      throw new Error('WASA root_secret record has no valid 32-byte entry');
    }

    const botJid = options.botJid ?? record.botJid;
    const senderJid = this.host.ownLid() ?? this.host.ownPn();
    if (!senderJid) {
      throw new Error('Missing own LID or PN JID on host');
    }

    await this.host.ensureBotSession(botJid);

    const requestId = crypto.randomUUID();
    const stanzaId = this.host.generateStanzaId();
    const timeoutMs = options.timeoutMs ?? 30_000;

    let cancelRpc!: (err: Error) => void;
    const responsePromise = new Promise<MuseRpcResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.rpcWaiters.delete(requestId);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelRpc = fail;

      this.pendingWaiters.add(fail);
      this.rpcWaiters.set(requestId, (res) => {
        cleanup();
        if (res.status === 'error') {
          reject(
            new Error(
              `Hatch RPC "${method}" failed (${res.errorCode ?? 'error'}): ${res.errorMessage ?? 'unknown error'}`,
            ),
          );
          return;
        }
        resolve(res);
      });

      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Hatch RPC "${method}" (${requestId}) after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void responsePromise.catch(() => {});

    const innerProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: requestBytes,
            timestampMs: Date.now(),
            requestId,
          },
        },
      },
      messageContextInfo: {
        messageSecret: crypto.randomBytes(32),
        botMetadata: {
          timezone: this.defaultTimezone,
          capabilityMetadata: {
            capabilities: DEFAULT_CAPABILITIES,
          },
        },
      },
    }).finish();

    const { encIv, encPayload } = encryptWasaMessage({
      rootSecret: active.secret,
      stanzaId,
      senderLidJid: senderJid,
      botJid,
      plaintext: innerProto,
    });

    const botOuterPadded = encodeWAMessage({
      secretEncryptedMessage: {
        targetMessageKey: {
          remoteJid: botJid,
          fromMe: true,
          id: active.id,
        },
        encPayload,
        encIv,
      },
    });

    const botEnc = await this.host.encryptSignal(botJid, botOuterPadded);
    const stanzaContent: MuseBinaryNode[] = [
      {
        tag: 'participants',
        attrs: {},
        content: [
          {
            tag: 'to',
            attrs: { jid: botJid },
            content: [
              { tag: 'enc', attrs: { v: '2', type: botEnc.type }, content: botEnc.ciphertext },
            ],
          },
        ],
      },
    ];

    if (botEnc.type === 'pkmsg') {
      const identity = this.host.getSignedDeviceIdentity();
      if (!identity) {
        cancelRpc(new Error('Missing signed device identity for pkmsg stanza'));
        throw new Error('Missing signed device identity for pkmsg stanza');
      }
      stanzaContent.push({
        tag: 'device-identity',
        attrs: {},
        content: identity,
      });
    }

    if (this.destroyed) {
      const destroyedErr = new Error('MuseManager has been destroyed');
      cancelRpc(destroyedErr);
      throw destroyedErr;
    }

    const ackWatcher = this.host.watchAck(stanzaId, options.ackTimeoutMs ?? 15_000);
    try {
      await this.host.sendNode({
        tag: 'message',
        attrs: {
          id: stanzaId,
          to: botJid,
          type: 'text',
        },
        content: stanzaContent,
      });
      const ack = await ackWatcher.promise;
      if (ack.error) {
        throw new Error(`Muse RPC stanza ${stanzaId} rejected by server (error=${ack.error})`);
      }
    } catch (err) {
      ackWatcher.cancel();
      cancelRpc(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return responsePromise;
  }

  /** Requests the agent to stream bootstrap sections (`agent.status`, `identity.updated`, `hitl.snapshot`). */
  async bootstrap(
    sections: string[] = ['agent.status', 'identity.updated', 'hitl.snapshot'],
    options: MuseRpcOptions = {},
  ): Promise<MuseBootstrapEvent> {
    const res = await this.requestMetadata('channel.bootstrap', { sections }, options);
    const accepted = Array.isArray(res.body?.accepted)
      ? res.body.accepted.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      kind: 'channel.bootstrap',
      status: res.status,
      accepted,
      body: res.body,
      requestId: res.requestId,
    };
  }

  /** Triggers `channel.bootstrap(["identity.updated"])` and resolves with the agent's name and avatar descriptors. */
  async fetchIdentity(options: MuseRpcOptions = {}): Promise<MuseIdentityEvent> {
    this.assertNotDestroyed();
    const timeoutMs = options.timeoutMs ?? 30_000;
    const expectedBotJid =
      options.botJid ?? this.defaultBotJid ?? (await this.resolveRootSecretRecord())?.botJid;

    let cancelIdentity!: (err: Error) => void;
    const identityPromise = new Promise<MuseIdentityEvent>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.identityWaiters.delete(onIdentity);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelIdentity = fail;

      const onIdentity = (evt: MuseIdentityEvent, fromBotJid: string): void => {
        if (expectedBotJid && fromBotJid !== expectedBotJid) {
          return;
        }
        cleanup();
        resolve(evt);
      };

      this.pendingWaiters.add(fail);
      this.identityWaiters.add(onIdentity);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for identity.updated after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void identityPromise.catch(() => {});

    try {
      await this.bootstrap(['identity.updated'], options);
    } catch (err) {
      cancelIdentity(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return identityPromise;
  }

  /** Sends a HITL approval decision (`hitl.approval.decide`) to the agent. */
  async decideApproval(
    params: MuseDecideApprovalParams,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    const body: Record<string, unknown> = {
      approval_id: params.approvalId,
      decision: params.decision,
    };
    if (params.alwaysScope && params.alwaysScope.length > 0) {
      body.always_scope = params.alwaysScope;
    }
    if (params.credentialId && params.credentialId.trim().length > 0) {
      body.credential_id = params.credentialId;
    }
    return this.requestMetadata('hitl.approval.decide', body, options);
  }

  /** Selects a payment method for a checkout HITL approval (`hitl.payment.select`). */
  async selectPayment(
    params: MuseSelectPaymentParams,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    return this.requestMetadata(
      'hitl.payment.select',
      {
        approval_id: params.approvalId,
        payment_id: params.paymentId,
      },
      { timeoutMs: 10_000, ...options },
    );
  }

  /** Executes an idea card via `ideas.execute` over `hatchMetadataSync`. */
  async executeIdea(
    params: Record<string, unknown>,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    return this.requestMetadata('ideas.execute', params, options);
  }

  async downloadMedia(
    descriptor: MuseMediaDescriptor,
    options?: DownloadMuseMediaOptions,
  ): Promise<Uint8Array> {
    this.assertNotDestroyed();
    return downloadMuseMedia(this.host, descriptor, options);
  }

  async downloadMediaStream(
    descriptor: MuseMediaDescriptor,
    options?: DownloadMuseMediaStreamOptions,
  ): Promise<Readable> {
    this.assertNotDestroyed();
    return downloadMuseMediaStream(this.host, descriptor, options);
  }

  async downloadMediaToFile(
    descriptor: MuseMediaDescriptor,
    filePath: string,
    options?: DownloadMuseMediaOptions,
  ): Promise<DownloadMuseMediaFileResult> {
    this.assertNotDestroyed();
    return downloadMuseMediaToFile(this.host, descriptor, filePath, options);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.rejectPendingWaiters(new Error('MuseManager destroyed'));
    this.rootWaiters.clear();
    this.identityWaiters.clear();
    for (const dispose of this.disposers) {
      dispose();
    }
    this.disposers.length = 0;
    this.removeAllListeners();
    this.typedEv.removeAllListeners();
  }
}

export function createMuseManager(
  sockOrHost: WASocket | MuseHost,
  options?: MuseManagerOptions,
): MuseManager {
  const host = isMuseHost(sockOrHost)
    ? sockOrHost
    : createBaileysMuseHost(sockOrHost, { syncActionData: options?.syncActionData });
  return new MuseManager(host, options);
}
