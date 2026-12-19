import type { Readable } from 'node:stream';
import type { MediaType } from 'baileys';
import type { WasaRootSecretRecord } from './store.js';

export interface MuseBinaryNode {
  tag: string;
  attrs: Record<string, string>;
  content?: MuseBinaryNode[] | string | Uint8Array;
}

export interface MuseSignalCiphertext {
  type: 'pkmsg' | 'msg';
  ciphertext: Uint8Array;
}

export interface IncomingMsmsgStanza {
  stanzaId: string;
  from: string;
  editMode: string;
  editTargetId: string;
  targetSecretId?: string;
  encBytes: Uint8Array;
}

export interface StanzaAckEvent {
  stanzaId: string;
  from: string;
  attrs: Record<string, string>;
}

export interface MmsDownloadRequest {
  directPath: string;
  /** 32-byte MMS media key. */
  mediaKey: Uint8Array;
  mediaType: MediaType;
  url?: string;
  signal?: AbortSignal;
}

export interface MmsUploadRequest {
  bytes: Uint8Array;
  mediaType: MediaType;
  timeoutMs?: number;
}

export interface MmsUploadResult {
  mediaUrl: string;
  directPath: string;
  mediaKey: Uint8Array;
  fileSha256: Uint8Array;
  fileEncSha256: Uint8Array;
  fileLength: number;
  mediaKeyTimestamp: number;
}

export interface AckWatcher {
  promise: Promise<Record<string, string>>;
  cancel(): void;
}

export interface MuseHost {
  ownLid(): string | undefined;
  ownPn(): string | undefined;
  isConnected(): boolean;
  generateStanzaId(): string;
  /** Encoded `ADVSignedDeviceIdentity`, required when sending a Signal `pkmsg`. */
  getSignedDeviceIdentity(): Uint8Array | undefined;

  ensureBotSession(botJid: string): Promise<void>;
  hasSignalSession(jid: string): Promise<boolean>;
  encryptSignal(jid: string, paddedProtoBytes: Uint8Array): Promise<MuseSignalCiphertext>;

  sendNode(node: MuseBinaryNode): Promise<void>;
  query(node: MuseBinaryNode, timeoutMs?: number): Promise<MuseBinaryNode>;
  watchAck(stanzaId: string, timeoutMs?: number): AckWatcher;

  resyncAppState(force?: boolean): Promise<void>;
  downloadMms(request: MmsDownloadRequest): Promise<Uint8Array>;
  downloadMmsStream(request: MmsDownloadRequest): Promise<Readable>;
  uploadMms(request: MmsUploadRequest): Promise<MmsUploadResult>;

  onMsmsg(handler: (stanza: IncomingMsmsgStanza) => void | Promise<void>): () => void;
  onSyncDRootSecret(
    handler: (record: WasaRootSecretRecord) => void | Promise<void>,
    onIgnored?: (record: WasaRootSecretRecord) => void,
  ): () => void;
  onReceipt(handler: (receipt: StanzaAckEvent) => void): () => void;
  onConnectionChange(handler: (connected: boolean) => void): () => void;
}
