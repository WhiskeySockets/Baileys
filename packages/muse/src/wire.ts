import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { MEDIA_HKDF_KEY_MAPPING, proto, type MediaType } from 'baileys';

export type MuseMediaKind = 'generated' | 'attachment' | 'avatar' | 'unknown';
export type MuseMediaOrigin = 'file_metadata' | 'identity' | 'scan';

export interface MuseMediaDescriptor {
  /** Deterministic identifier: hex(fileSha256) when present, otherwise SHA-256 hex of directPath. */
  id: string;
  kind: MuseMediaKind;
  origin: MuseMediaOrigin;
  directPath: string;
  /** 32-byte MMS media key decoded from `media_key_b64` / `media_key`. */
  mediaKey: Uint8Array;
  mimeType: string;
  mediaType: MediaType;
  fileSha256?: Uint8Array;
  fileEncSha256?: Uint8Array;
  fileLength?: number;
  mediaKeyTimestampMs?: number;
  width?: number;
  height?: number;
  seconds?: number;
  filename?: string;
  description?: string;
  contentHash?: string;
  thumbnailJpegBase64?: string;
  sidecarBase64?: string;
  url?: string;
}

export type MuseAvatarVideoVariant = 'idle' | 'working' | 'making_something';

export type MuseHitlDecision =
  | 'allow'
  | 'allow_once'
  | 'allow_session'
  | 'allow_today'
  | 'allow_always'
  | 'auto_allow'
  | 'deny'
  | 'deny_always';

export interface MuseAgentStatusEvent {
  kind: 'agent.status';
  agentId: string;
  sessionId: string;
  messageId?: string;
  activityCode: string;
  activityText: string;
  activityEmoji?: string;
  online?: boolean;
  isThread: boolean;
  seq?: number;
  timestampMs?: number;
}

export interface MuseIdentityEvent {
  kind: 'identity.updated';
  name?: string;
  avatarStatic?: MuseMediaDescriptor;
  /** All animated avatar video variants keyed by server variant name (e.g. `idle`, `working`, `making_something`, `connecting`, `milestone_level_up`, `waiting_for_subagents`). */
  avatarVideos: Record<string, MuseMediaDescriptor>;
  media: MuseMediaDescriptor[];
  raw: Record<string, unknown>;
}

export interface MuseBootstrapEvent {
  kind: 'channel.bootstrap';
  status: string;
  accepted: string[];
  body?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  requestId?: string;
}

export interface MuseRpcResponseEvent {
  kind: 'rpc.response';
  method: string;
  status: string;
  body?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  requestId?: string;
}

export interface MuseHitlDecisionOption {
  kind?: string;
  label?: string;
  scope?: string;
  raw: Record<string, unknown>;
}

export interface MuseHitlApprovalEvent {
  kind: 'hitl.approval_record';
  approvalId: string;
  status?: string;
  decision?: string;
  lifecycle?: string;
  decisionOptions: MuseHitlDecisionOption[];
  payload?: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
  raw: Record<string, unknown>;
}

export interface MuseNotificationEvent {
  kind: 'notification';
  notificationId?: string;
  deduplicationKey?: string;
  notificationType?: string;
  sourceSubjectId?: string;
  title?: string;
  body?: string;
  expiresAtMs?: number;
  seq?: number;
  timestampMs?: number;
  raw: Record<string, unknown>;
}

export interface MuseActivityUpdatedEvent {
  kind: 'activity.updated';
  payload: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
  raw: Record<string, unknown>;
}

export interface MuseBrowserTaskEvent {
  kind: 'browser_task.presentation';
  payload: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
  raw: Record<string, unknown>;
}

export interface MuseIdeasSnapshotEvent {
  kind: 'ideas.snapshot';
  payload: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
  raw: Record<string, unknown>;
}

export interface MuseGenericControlEvent {
  kind: 'event';
  eventName: string;
  payload: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
}

export interface MuseUnknownControlEvent {
  kind: 'unknown';
  raw: Record<string, unknown>;
}

export type MuseControlEvent =
  | MuseAgentStatusEvent
  | MuseIdentityEvent
  | MuseBootstrapEvent
  | MuseRpcResponseEvent
  | MuseHitlApprovalEvent
  | MuseNotificationEvent
  | MuseActivityUpdatedEvent
  | MuseBrowserTaskEvent
  | MuseIdeasSnapshotEvent
  | MuseGenericControlEvent
  | MuseUnknownControlEvent;

export interface MuseInlineWidget {
  id?: string;
  kind: string;
  data?: unknown;
  state?: string;
  raw: Record<string, unknown>;
}

export interface MuseRichResource {
  kind?: string;
  uri?: string;
  label?: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface MuseRichResponse {
  responseId: string;
  text: string;
  sections: string[];
  sessionId?: string;
  parentAgentId?: string;
  messageId?: string;
  isThread?: boolean;
  transcriptSurface?: string;
  eventName?: string;
  eventPayload?: Record<string, unknown>;
  media: MuseMediaDescriptor[];
  inlineWidgets: MuseInlineWidget[];
  resources: MuseRichResource[];
  raw: Record<string, unknown>;
}

/** Maximum allowed UTF-8 byte length for a `hatchMetadataSync` JSON payload. */
export const MAX_HATCH_METADATA_SYNC_BYTES = 60_000;

const SENSITIVE_KEY_PATTERN = /media_?key|secret|token|signature/i;
const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();

/** Encodes a `hatchMetadataSync` JSON RPC request envelope and enforces the 60,000-byte protocol limit. */
export function encodeHatchMetadataRequest(
  method: string,
  params?: Record<string, unknown>,
  acceptsGzip = true,
): Uint8Array {
  const payload: Record<string, unknown> = { method };
  if (params !== undefined) {
    payload.params = params;
  }
  if (acceptsGzip) {
    payload.accepts_encoding = ['gzip'];
  }
  const encoded = utf8Encoder.encode(
    JSON.stringify({
      version: 1,
      type: 'req',
      payload,
    }),
  );
  if (encoded.length > MAX_HATCH_METADATA_SYNC_BYTES) {
    throw new Error(
      `Hatch metadata request "${method}" (${encoded.length} bytes) exceeds ${MAX_HATCH_METADATA_SYNC_BYTES}-byte limit`,
    );
  }
  return encoded;
}

function isBaileysMediaType(value: string): value is MediaType {
  return Object.prototype.hasOwnProperty.call(MEDIA_HKDF_KEY_MAPPING, value);
}

function resolveMediaType(mimeType: string, explicitType?: string): MediaType {
  if (explicitType && isBaileysMediaType(explicitType)) {
    return explicitType;
  }
  if (mimeType.startsWith('video/')) {
    return 'video';
  }
  if (mimeType.startsWith('audio/')) {
    return 'audio';
  }
  if (mimeType.startsWith('image/')) {
    return 'image';
  }
  return 'document';
}

function isWhatsAppMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.endsWith('.whatsapp.net');
  } catch {
    return false;
  }
}

function decodeOptionalSha256(value: unknown): Uint8Array | undefined | null {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const decoded = new Uint8Array(Buffer.from(value, 'base64'));
  return decoded.length === 32 ? decoded : null;
}

function computeMediaId(directPath: string, fileSha256?: Uint8Array): string {
  if (fileSha256 && fileSha256.length > 0) {
    return Buffer.from(fileSha256).toString('hex');
  }
  return crypto.createHash('sha256').update(directPath, 'utf8').digest('hex');
}

function deduplicateMedia(items: MuseMediaDescriptor[]): MuseMediaDescriptor[] {
  const seen = new Set<string>();
  const unique: MuseMediaDescriptor[] = [];
  for (const item of items) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function buildMediaDescriptor(
  rec: Record<string, unknown>,
  options: {
    kind: MuseMediaKind;
    origin: MuseMediaOrigin;
    fallbackMeta?: {
      filename?: string;
      fileLength?: number;
      mimeType?: string;
      description?: string;
      contentHash?: string;
      thumbnailJpegBase64?: string;
    };
  },
): MuseMediaDescriptor | null {
  const directPath =
    typeof rec.direct_path === 'string'
      ? rec.direct_path
      : typeof rec.directPath === 'string'
        ? rec.directPath
        : null;
  const mediaKeyBase64 =
    typeof rec.media_key_b64 === 'string'
      ? rec.media_key_b64
      : typeof rec.media_key === 'string'
        ? rec.media_key
        : typeof rec.mediaKey === 'string'
          ? rec.mediaKey
          : null;

  if (!directPath || !directPath.startsWith('/') || !mediaKeyBase64) {
    return null;
  }

  const mediaKey = new Uint8Array(Buffer.from(mediaKeyBase64, 'base64'));
  if (mediaKey.length !== 32) {
    return null;
  }
  const ownMimeType =
    typeof rec.mime_type === 'string'
      ? rec.mime_type
      : typeof rec.mimeType === 'string'
        ? rec.mimeType
        : undefined;
  const mimeType = ownMimeType ?? options.fallbackMeta?.mimeType ?? 'application/octet-stream';
  const explicitType = typeof rec.media_type === 'string' ? rec.media_type : undefined;
  const rawUrl = typeof rec.url === 'string' ? rec.url : undefined;
  const validUrl = rawUrl && isWhatsAppMediaUrl(rawUrl) ? rawUrl : undefined;
  const fileSha256 = decodeOptionalSha256(rec.file_sha256_b64 ?? rec.file_sha256);
  const fileEncSha256 = decodeOptionalSha256(rec.file_enc_sha256_b64 ?? rec.file_enc_sha256);
  if (fileSha256 === null || fileEncSha256 === null) {
    return null;
  }
  const fileLength =
    typeof rec.file_length === 'number'
      ? rec.file_length
      : typeof rec.size_bytes === 'number'
        ? rec.size_bytes
        : options.fallbackMeta?.fileLength;
  const filename =
    typeof rec.filename === 'string' ? rec.filename : options.fallbackMeta?.filename;

  return {
    id: computeMediaId(directPath, fileSha256),
    kind: options.kind,
    origin: options.origin,
    directPath,
    mediaKey,
    mimeType,
    mediaType: resolveMediaType(mimeType, explicitType),
    fileSha256,
    fileEncSha256,
    fileLength,
    mediaKeyTimestampMs:
      typeof rec.media_key_timestamp_ms === 'number' ? rec.media_key_timestamp_ms : undefined,
    width: typeof rec.width === 'number' ? rec.width : undefined,
    height: typeof rec.height === 'number' ? rec.height : undefined,
    seconds: typeof rec.seconds === 'number' ? rec.seconds : undefined,
    filename,
    description:
      typeof rec.description === 'string' ? rec.description : options.fallbackMeta?.description,
    contentHash:
      typeof rec.content_hash === 'string' ? rec.content_hash : options.fallbackMeta?.contentHash,
    thumbnailJpegBase64:
      typeof rec.thumbnail_jpeg_b64 === 'string'
        ? rec.thumbnail_jpeg_b64
        : options.fallbackMeta?.thumbnailJpegBase64,
    sidecarBase64: typeof rec.sidecar_b64 === 'string' ? rec.sidecar_b64 : undefined,
    url: validUrl,
  };
}

function collectEmbeddedMedia(
  value: unknown,
  out: MuseMediaDescriptor[],
  options: { kind: MuseMediaKind; origin: MuseMediaOrigin },
): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        collectEmbeddedMedia(JSON.parse(trimmed), out, options);
      } catch {
        return;
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectEmbeddedMedia(item, out, options);
    }
    return;
  }

  if (value === null || typeof value !== 'object') {
    return;
  }

  const rec = value as Record<string, unknown>;
  const descriptor = buildMediaDescriptor(rec, {
    kind: options.kind,
    origin: options.origin,
  });
  if (descriptor) {
    out.push(descriptor);
  }

  for (const child of Object.values(rec)) {
    collectEmbeddedMedia(child, out, options);
  }
}

function extractFileMetadataMedia(envelope: Record<string, unknown> | null): MuseMediaDescriptor[] {
  if (!envelope) {
    return [];
  }
  const fileMetadata = envelope.file_metadata;
  if (fileMetadata === null || typeof fileMetadata !== 'object' || Array.isArray(fileMetadata)) {
    return [];
  }

  const results: MuseMediaDescriptor[] = [];
  for (const entry of Object.values(fileMetadata as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const entryRec = entry as Record<string, unknown>;
    const fallbackMeta = {
      filename: typeof entryRec.filename === 'string' ? entryRec.filename : undefined,
      fileLength:
        typeof entryRec.file_length === 'number'
          ? entryRec.file_length
          : typeof entryRec.size_bytes === 'number'
            ? entryRec.size_bytes
            : undefined,
      mimeType:
        typeof entryRec.mime_type === 'string'
          ? entryRec.mime_type
          : typeof entryRec.mimeType === 'string'
            ? entryRec.mimeType
            : undefined,
      description: typeof entryRec.description === 'string' ? entryRec.description : undefined,
      contentHash: typeof entryRec.content_hash === 'string' ? entryRec.content_hash : undefined,
      thumbnailJpegBase64:
        typeof entryRec.thumbnail_jpeg_b64 === 'string' ? entryRec.thumbnail_jpeg_b64 : undefined,
    };

    const encrypted = entryRec.encrypted_media;
    const target =
      encrypted !== null && typeof encrypted === 'object' && !Array.isArray(encrypted)
        ? (encrypted as Record<string, unknown>)
        : entryRec;

    const descriptor = buildMediaDescriptor(target, {
      kind: 'generated',
      origin: 'file_metadata',
      fallbackMeta,
    });
    if (descriptor) {
      results.push(descriptor);
    }
  }

  return deduplicateMedia(results);
}

/** Recursively extracts embedded MMS media descriptors (`direct_path` + `media_key_b64`) including inside stringified JSON envelopes. */
export function extractEmbeddedMedia(
  value: unknown,
  options: { kind?: MuseMediaKind; origin?: MuseMediaOrigin } = {},
): MuseMediaDescriptor[] {
  const results: MuseMediaDescriptor[] = [];
  collectEmbeddedMedia(value, results, {
    kind: options.kind ?? 'unknown',
    origin: options.origin ?? 'scan',
  });
  return deduplicateMedia(results);
}

/** Redacts secret fields (`media_key*`, `secret`, `token`, `signature`) recursively for safe logging. */
export function sanitizeLogPayload(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return sanitizeLogPayload(JSON.parse(trimmed));
      } catch {
        return value;
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogPayload(item));
  }

  if (value !== null && typeof value === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        if (typeof entry === 'string') {
          sanitized[key] = `<redacted:${entry.length}chars>`;
        } else if (entry instanceof Uint8Array) {
          sanitized[key] = `<redacted:${entry.byteLength}bytes>`;
        } else {
          sanitized[key] = '<redacted>';
        }
      } else {
        sanitized[key] = sanitizeLogPayload(entry);
      }
    }
    return sanitized;
  }

  return value;
}

function extractSectionTexts(raw: Record<string, unknown>): string[] {
  const sections = raw.sections;
  if (!Array.isArray(sections)) {
    return [];
  }

  const texts: string[] = [];
  for (const section of sections) {
    if (section === null || typeof section !== 'object') {
      continue;
    }
    const viewModel = (section as Record<string, unknown>).view_model;
    if (viewModel === null || typeof viewModel !== 'object') {
      continue;
    }
    const primitive = (viewModel as Record<string, unknown>).primitive;
    if (primitive === null || typeof primitive !== 'object') {
      continue;
    }
    const text = (primitive as Record<string, unknown>).text;
    if (typeof text === 'string' && text.length > 0) {
      texts.push(text);
    }
  }
  return texts;
}

function parseJarvisEnvelope(raw: Record<string, unknown>): Record<string, unknown> | null {
  const passthrough = raw.passthrough_payload;
  if (passthrough === null || typeof passthrough !== 'object') {
    return null;
  }
  const envelope = (passthrough as Record<string, unknown>).jarvis_envelope;
  if (typeof envelope === 'string') {
    try {
      const parsed = JSON.parse(envelope) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope)) {
    return envelope as Record<string, unknown>;
  }
  return null;
}

function decodeUnifiedResponseJson(
  unified: proto.IAIRichResponseUnifiedResponse | null | undefined,
): Record<string, unknown> | null {
  if (!unified) {
    return null;
  }

  let jsonBytes: Uint8Array | null = null;
  if (unified.data && unified.data.length > 0) {
    jsonBytes = unified.data;
  } else if (unified.gzipData && unified.gzipData.length > 0) {
    try {
      jsonBytes = zlib.gunzipSync(unified.gzipData);
    } catch {
      return null;
    }
  }

  if (!jsonBytes) {
    return null;
  }

  try {
    const parsed = JSON.parse(utf8Decoder.decode(jsonBytes)) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseOptionalJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainObject(parsed)) {
          return parsed;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Parses `richResponseMessage.unifiedResponse` (direct or inside `protocolMessage.editedMessage`). */
export function parseRichResponseMessage(message: proto.IMessage): MuseRichResponse | null {
  const rich =
    message.richResponseMessage ?? message.protocolMessage?.editedMessage?.richResponseMessage;
  const raw = decodeUnifiedResponseJson(rich?.unifiedResponse);
  if (!raw || typeof raw.response_id !== 'string') {
    return null;
  }

  const sections = extractSectionTexts(raw);
  const envelope = parseJarvisEnvelope(raw);
  const streamRow =
    envelope && envelope.stream_event_row !== null && typeof envelope.stream_event_row === 'object'
      ? (envelope.stream_event_row as Record<string, unknown>)
      : null;

  const displayText =
    streamRow && typeof streamRow.display_text === 'string' && streamRow.display_text.length > 0
      ? streamRow.display_text
      : sections.join('\n\n');

  const fileMetadataMedia = extractFileMetadataMedia(envelope);
  const media =
    fileMetadataMedia.length > 0
      ? fileMetadataMedia
      : extractEmbeddedMedia(raw, { kind: 'unknown', origin: 'scan' });

  const inlineWidgets: MuseInlineWidget[] = Array.isArray(envelope?.inline_widgets)
    ? envelope.inline_widgets
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : undefined,
          kind: typeof item.kind === 'string' ? item.kind : 'unknown',
          data: item.data,
          state: typeof item.state === 'string' ? item.state : undefined,
          raw: item,
        }))
    : [];

  const resources: MuseRichResource[] = Array.isArray(streamRow?.resources)
    ? streamRow.resources
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => ({
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          uri: typeof item.uri === 'string' ? item.uri : undefined,
          label: typeof item.label === 'string' ? item.label : undefined,
          mimeType: typeof item.mime_type === 'string' ? item.mime_type : undefined,
          metadata: parseOptionalJsonObject(item.metadata),
          raw: item,
        }))
    : [];

  return {
    responseId: raw.response_id,
    text: displayText,
    sections,
    sessionId: typeof streamRow?.session_id === 'string' ? streamRow.session_id : undefined,
    parentAgentId:
      typeof streamRow?.parent_agent_id === 'string' ? streamRow.parent_agent_id : undefined,
    messageId: typeof streamRow?.message_id === 'string' ? streamRow.message_id : undefined,
    isThread: typeof streamRow?.is_thread === 'boolean' ? streamRow.is_thread : undefined,
    transcriptSurface:
      typeof streamRow?.transcript_surface === 'string' ? streamRow.transcript_surface : undefined,
    eventName: typeof streamRow?.event_name === 'string' ? streamRow.event_name : undefined,
    eventPayload: parseOptionalJsonObject(streamRow?.payload),
    media,
    inlineWidgets,
    resources,
    raw,
  };
}

/** Decodes a decrypted `msmsg` `proto.Message` buffer and extracts its `MuseRichResponse`, if present. */
export function parseRichResponsePayload(plaintext: Uint8Array): MuseRichResponse | null {
  try {
    const decoded = proto.Message.decode(plaintext);
    return parseRichResponseMessage(decoded);
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeResponseBody(
  envelopePayload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (envelopePayload.body_encoding === 'gzip' && typeof envelopePayload.body === 'string') {
    try {
      const gunzipped = zlib.gunzipSync(Buffer.from(envelopePayload.body, 'base64'));
      const parsed = JSON.parse(utf8Decoder.decode(gunzipped)) as unknown;
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (isPlainObject(envelopePayload.body)) {
    return envelopePayload.body;
  }
  return undefined;
}

function parseIdentityEvent(inner: Record<string, unknown>): MuseIdentityEvent {
  const avatar = isPlainObject(inner.avatar) ? inner.avatar : null;
  let avatarStatic: MuseMediaDescriptor | undefined;
  const avatarVideos = Object.create(null) as Record<string, MuseMediaDescriptor>;

  if (avatar && isPlainObject(avatar.secure_image)) {
    avatarStatic =
      buildMediaDescriptor(avatar.secure_image, { kind: 'avatar', origin: 'identity' }) ??
      undefined;
  }

  if (avatar && Array.isArray(avatar.secure_video_variants)) {
    for (const item of avatar.secure_video_variants) {
      if (!isPlainObject(item) || typeof item.variant !== 'string' || item.variant.length === 0) {
        continue;
      }
      const mediaObj = isPlainObject(item.media) ? item.media : item;
      const descriptor = buildMediaDescriptor(mediaObj, { kind: 'avatar', origin: 'identity' });
      if (descriptor) {
        avatarVideos[item.variant] = descriptor;
      }
    }
  } else if (avatar && isPlainObject(avatar.secure_video_variants)) {
    for (const [variant, value] of Object.entries(avatar.secure_video_variants)) {
      if (variant.length === 0 || !isPlainObject(value)) {
        continue;
      }
      const mediaObj = isPlainObject(value.media) ? value.media : value;
      const descriptor = buildMediaDescriptor(mediaObj, { kind: 'avatar', origin: 'identity' });
      if (descriptor) {
        avatarVideos[variant] = descriptor;
      }
    }
  }

  if (avatar && isPlainObject(avatar.states)) {
    for (const [variant, value] of Object.entries(avatar.states)) {
      if (variant.length === 0 || !isPlainObject(value) || avatarVideos[variant]) {
        continue;
      }
      const mediaObj = isPlainObject(value.secure_video) ? value.secure_video : value;
      const descriptor = buildMediaDescriptor(mediaObj, { kind: 'avatar', origin: 'identity' });
      if (descriptor) {
        avatarVideos[variant] = descriptor;
      }
    }
  }

  return {
    kind: 'identity.updated',
    name: typeof inner.name === 'string' ? inner.name : undefined,
    avatarStatic,
    avatarVideos,
    media: extractEmbeddedMedia(inner, { kind: 'avatar', origin: 'identity' }),
    raw: inner,
  };
}

function parseHitlApprovalEvent(
  inner: Record<string, unknown>,
  envelopePayload: Record<string, unknown>,
): MuseHitlApprovalEvent {
  const record = isPlainObject(inner.record)
    ? inner.record
    : isPlainObject(inner.approval_record)
      ? inner.approval_record
      : isPlainObject(inner.approval)
        ? inner.approval
        : inner;

  const decisionOptions: MuseHitlDecisionOption[] = Array.isArray(record.decision_options)
    ? record.decision_options
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => ({
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          label:
            typeof item.label_text === 'string'
              ? item.label_text
              : typeof item.label === 'string'
                ? item.label
                : undefined,
          scope: typeof item.scope === 'string' ? item.scope : undefined,
          raw: item,
        }))
    : [];

  return {
    kind: 'hitl.approval_record',
    approvalId: typeof record.approval_id === 'string' ? record.approval_id : '',
    status: typeof record.status === 'string' ? record.status : undefined,
    decision: typeof record.decision === 'string' ? record.decision : undefined,
    lifecycle: typeof record.lifecycle === 'string' ? record.lifecycle : undefined,
    decisionOptions,
    payload: isPlainObject(record.payload) ? record.payload : undefined,
    seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
    timestampMs: typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
    raw: inner,
  };
}

function parseNotificationEvent(
  inner: Record<string, unknown>,
  envelopePayload: Record<string, unknown>,
): MuseNotificationEvent {
  const presentation = isPlainObject(inner.presentation) ? inner.presentation : null;
  return {
    kind: 'notification',
    notificationId:
      typeof inner.channel_notification_id === 'string'
        ? inner.channel_notification_id
        : undefined,
    deduplicationKey:
      typeof inner.deduplication_key === 'string' ? inner.deduplication_key : undefined,
    notificationType:
      typeof inner.channel_notification_type === 'string'
        ? inner.channel_notification_type
        : undefined,
    sourceSubjectId:
      typeof inner.source_subject_id === 'string' ? inner.source_subject_id : undefined,
    title: typeof presentation?.title === 'string' ? presentation.title : undefined,
    body: typeof presentation?.body === 'string' ? presentation.body : undefined,
    expiresAtMs:
      typeof inner.notification_expires_at_ms === 'number'
        ? inner.notification_expires_at_ms
        : undefined,
    seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
    timestampMs: typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
    raw: inner,
  };
}

/** Parses `protocolMessage.aiMetadataOperation.hatchMetadataSync` JSON control and telemetry events. */
export function parseControlEventMessage(message: proto.IMessage): MuseControlEvent | null {
  const sync = message.protocolMessage?.aiMetadataOperation?.hatchMetadataSync;
  if (!sync?.data || sync.data.length === 0) {
    return null;
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(utf8Decoder.decode(sync.data)) as unknown;
    if (!isPlainObject(parsed)) {
      return null;
    }
    raw = parsed;
  } catch {
    return null;
  }

  const envelopePayload = isPlainObject(raw.payload) ? raw.payload : null;

  if (raw.type === 'res' && envelopePayload && typeof envelopePayload.method === 'string') {
    const method = envelopePayload.method;
    const status =
      typeof envelopePayload.status === 'string'
        ? envelopePayload.status
        : typeof raw.status === 'string'
          ? raw.status
          : 'unknown';
    const body = decodeResponseBody(envelopePayload);
    const errorCode =
      typeof envelopePayload.error_code === 'string' ? envelopePayload.error_code : undefined;
    const errorMessage =
      typeof envelopePayload.error_message === 'string' ? envelopePayload.error_message : undefined;
    const requestId = sync.requestId ?? undefined;

    if (method === 'channel.bootstrap') {
      if (envelopePayload.body !== undefined && body === undefined) {
        return {
          kind: 'channel.bootstrap',
          status: 'error',
          accepted: [],
          errorCode: errorCode ?? 'INVALID_BODY',
          errorMessage: errorMessage ?? 'Failed to decode channel.bootstrap response body',
          requestId,
        };
      }
      const accepted = Array.isArray(body?.accepted)
        ? body.accepted.filter((item): item is string => typeof item === 'string')
        : [];
      return {
        kind: 'channel.bootstrap',
        status,
        accepted,
        body,
        errorCode,
        errorMessage,
        requestId,
      };
    }

    return {
      kind: 'rpc.response',
      method,
      status,
      body,
      errorCode,
      errorMessage,
      requestId,
    };
  }

  if (raw.type === 'event' && envelopePayload) {
    const eventName = envelopePayload.event;
    let inner: Record<string, unknown> | null = isPlainObject(envelopePayload.payload)
      ? envelopePayload.payload
      : null;

    if (!inner && typeof envelopePayload.payload === 'string') {
      try {
        const parsedInner = JSON.parse(envelopePayload.payload) as unknown;
        if (isPlainObject(parsedInner)) {
          inner = parsedInner;
        }
      } catch {
        inner = null;
      }
    }

    if (eventName === 'agent.status' && inner) {
      return {
        kind: 'agent.status',
        agentId: typeof inner.agent_id === 'string' ? inner.agent_id : '',
        sessionId: typeof inner.session_id === 'string' ? inner.session_id : '',
        messageId: typeof inner.message_id === 'string' ? inner.message_id : undefined,
        activityCode: typeof inner.activity_code === 'string' ? inner.activity_code : '',
        activityText: typeof inner.activity_text === 'string' ? inner.activity_text : '',
        activityEmoji: typeof inner.activity_emoji === 'string' ? inner.activity_emoji : undefined,
        online: typeof inner.online === 'boolean' ? inner.online : undefined,
        isThread: Boolean(inner.is_thread),
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
      };
    }

    if (eventName === 'identity.updated' && inner) {
      return parseIdentityEvent(inner);
    }

    if (eventName === 'hitl.approval_record' && inner) {
      return parseHitlApprovalEvent(inner, envelopePayload);
    }

    if (eventName === 'notification' && inner) {
      return parseNotificationEvent(inner, envelopePayload);
    }

    if (eventName === 'activity.updated' && inner) {
      return {
        kind: 'activity.updated',
        payload: inner,
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
        raw: inner,
      };
    }

    if (eventName === 'browser_task.presentation' && inner) {
      return {
        kind: 'browser_task.presentation',
        payload: inner,
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
        raw: inner,
      };
    }

    if (eventName === 'ideas.snapshot' && inner) {
      return {
        kind: 'ideas.snapshot',
        payload: inner,
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
        raw: inner,
      };
    }

    if (typeof eventName === 'string' && inner) {
      return {
        kind: 'event',
        eventName,
        payload: inner,
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
      };
    }
  }

  return {
    kind: 'unknown',
    raw,
  };
}

/** Decodes a decrypted `msmsg` `proto.Message` buffer and extracts its Hatch control event, if present. */
export function parseControlEventPayload(plaintext: Uint8Array): MuseControlEvent | null {
  try {
    const decoded = proto.Message.decode(plaintext);
    return parseControlEventMessage(decoded);
  } catch {
    return null;
  }
}
