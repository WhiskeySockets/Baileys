import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, it } from 'node:test';
import { proto } from 'baileys';
import {
  encodeHatchMetadataRequest,
  extractEmbeddedMedia,
  MAX_HATCH_METADATA_SYNC_BYTES,
  parseControlEventPayload,
  parseRichResponsePayload,
  sanitizeLogPayload,
} from '../src/wire.js';

function loadFixture<T>(filename: string): T {
  const fullPath = path.resolve(import.meta.dirname, 'fixtures', filename);
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as T;
}

function encodeRichFixture(raw: Record<string, unknown>): Uint8Array {
  return proto.Message.encode({
    richResponseMessage: {
      unifiedResponse: {
        data: Buffer.from(JSON.stringify(raw), 'utf8'),
      },
    },
  }).finish();
}

describe('wire', () => {
  const sampleMediaKey = new Uint8Array(32).fill(0x42);
  const sampleMediaKeyB64 = Buffer.from(sampleMediaKey).toString('base64');
  const sampleSha = new Uint8Array(32).fill(0x11);
  const sampleShaB64 = Buffer.from(sampleSha).toString('base64');

  it('decodes richResponseMessage.unifiedResponse.data regardless of JSON key order and extracts media metadata', () => {
    const jarvisEnvelope = JSON.stringify({
      envelope_version: 1,
      file_metadata: {
        'sandbox://workspace/imagine_media/cat.webp': {
          filename: 'cat.webp',
          mime_type: 'image/jpeg',
          size_bytes: 348521,
          url: 'jarvis-media://523f86c5',
          encrypted_media: {
            direct_path: '/o1/v/t24/f2/m231/sample',
            media_key_b64: sampleMediaKeyB64,
            file_sha256_b64: sampleShaB64,
            file_enc_sha256_b64: sampleShaB64,
            media_type: 'image',
            mime_type: 'image/jpeg',
            file_length: 348521,
            media_key_timestamp_ms: 1797545144000,
            width: 1024,
            height: 768,
          },
        },
      },
      stream_event_row: {
        display_text: 'Aqui está a imagem.',
        session_id: '00000000-0000-0000-0000-000000000001',
        parent_agent_id: '00000000-0000-0000-0000-000000000002',
        message_id: 'assistant-msg-1',
        is_thread: true,
        transcript_surface: 'main_chat',
      },
    });

    const richJson = JSON.stringify({
      sections: [
        {
          view_model: {
            __typename: 'GenAISingleLayoutViewModel',
            primitive: {
              __typename: 'GenAIMarkdownTextUXPrimitive',
              text: 'Aqui está a imagem.',
            },
          },
        },
      ],
      passthrough_payload: {
        __typename: 'XMSGGenAIJarvisPayload',
        jarvis_envelope: jarvisEnvelope,
      },
      response_id: '00000000-0000-0000-0000-000000000003',
    });

    const protoBytes = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        editedMessage: {
          richResponseMessage: {
            unifiedResponse: {
              data: Buffer.from(richJson, 'utf8'),
            },
          },
        },
      },
    }).finish();

    const parsed = parseRichResponsePayload(protoBytes);

    assert.ok(parsed);
    assert.equal(parsed.responseId, '00000000-0000-0000-0000-000000000003');
    assert.equal(parsed.text, 'Aqui está a imagem.');
    assert.equal(parsed.sessionId, '00000000-0000-0000-0000-000000000001');
    assert.equal(parsed.parentAgentId, '00000000-0000-0000-0000-000000000002');
    assert.equal(parsed.isThread, true);
    assert.equal(parsed.media.length, 1);
    assert.equal(parsed.media[0]?.directPath, '/o1/v/t24/f2/m231/sample');
    assert.deepEqual(parsed.media[0]?.mediaKey, sampleMediaKey);
    assert.deepEqual(parsed.media[0]?.fileSha256, sampleSha);
    assert.deepEqual(parsed.media[0]?.fileEncSha256, sampleSha);
    assert.equal(parsed.media[0]?.mediaType, 'image');
    assert.equal(parsed.media[0]?.width, 1024);
    assert.equal(parsed.media[0]?.height, 768);
    assert.equal(parsed.media[0]?.filename, 'cat.webp');
    assert.equal(parsed.media[0]?.url, undefined);
    assert.equal(parsed.media[0]?.kind, 'generated');
    assert.equal(parsed.media[0]?.origin, 'file_metadata');
    assert.equal(parsed.media[0]?.id, Buffer.from(sampleSha).toString('hex'));
  });

  it('decodes gzip-compressed unifiedResponse.gzipData', () => {
    const richJson = JSON.stringify({
      response_id: 'resp-gzip-1',
      sections: [
        {
          view_model: {
            primitive: { text: 'Compressed reply' },
          },
        },
      ],
    });

    const protoBytes = proto.Message.encode({
      richResponseMessage: {
        unifiedResponse: {
          gzipData: zlib.gzipSync(Buffer.from(richJson, 'utf8')),
        },
      },
    }).finish();

    const parsed = parseRichResponsePayload(protoBytes);
    assert.ok(parsed);
    assert.equal(parsed.responseId, 'resp-gzip-1');
    assert.equal(parsed.text, 'Compressed reply');
  });

  it('decodes Hatch control events from protocolMessage.aiMetadataOperation.hatchMetadataSync', () => {
    const wrapEvent = (obj: Record<string, unknown>, requestId?: string): Uint8Array =>
      proto.Message.encode({
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
          aiMetadataOperation: {
            hatchMetadataSync: {
              data: Buffer.from(JSON.stringify(obj), 'utf8'),
              requestId,
            },
          },
        },
      }).finish();

    const statusEvt = parseControlEventPayload(
      wrapEvent({
        type: 'event',
        version: 1,
        payload: {
          event: 'agent.status',
          payload: {
            activity_code: 'working',
            activity_text: 'Criando imagem',
            agent_id: 'agent-1',
            session_id: 'session-1',
            message_id: 'msg-1',
            is_thread: true,
          },
          seq: 1205,
          ts_ms: 1797548538756,
        },
      }),
    );
    assert.ok(statusEvt);
    assert.equal(statusEvt.kind, 'agent.status');
    assert.equal(statusEvt.activityCode, 'working');
    assert.equal(statusEvt.sessionId, 'session-1');

    const identityEvt = parseControlEventPayload(
      wrapEvent({
        version: 1,
        type: 'event',
        payload: {
          event: 'identity.updated',
          payload: {
            avatar: {
              secure_image: {
                direct_path: '/o1/v/t24/f2/m234/avatar',
                media_key_b64: sampleMediaKeyB64,
                mime_type: 'image/webp',
                media_type: 'sticker',
                url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m234/avatar',
              },
            },
          },
        },
      }),
    );
    assert.ok(identityEvt);
    assert.equal(identityEvt.kind, 'identity.updated');
    assert.equal(identityEvt.media.length, 1);
    assert.equal(identityEvt.media[0]?.mediaType, 'sticker');
    assert.equal(identityEvt.media[0]?.kind, 'avatar');
    assert.equal(identityEvt.media[0]?.origin, 'identity');
    assert.equal(
      identityEvt.media[0]?.id,
      crypto.createHash('sha256').update('/o1/v/t24/f2/m234/avatar', 'utf8').digest('hex'),
    );
    assert.equal(identityEvt.media[0]?.url, 'https://mmg.whatsapp.net/o1/v/t24/f2/m234/avatar');

    const bootstrapEvt = parseControlEventPayload(
      wrapEvent(
        {
          version: 1,
          type: 'res',
          status: 'ok',
          payload: {
            method: 'channel.bootstrap',
            body: { accepted: ['agent.status', 'identity.updated', 'hitl.snapshot'] },
          },
        },
        'req-123',
      ),
    );
    assert.ok(bootstrapEvt);
    assert.equal(bootstrapEvt.kind, 'channel.bootstrap');
    assert.equal(bootstrapEvt.requestId, 'req-123');
    assert.deepEqual(bootstrapEvt.accepted, ['agent.status', 'identity.updated', 'hitl.snapshot']);

    const hitlEvt = parseControlEventPayload(
      wrapEvent({
        version: 1,
        type: 'event',
        payload: {
          event: 'hitl.approval_record',
          payload: {
            record: {
              approval_id: 'apr-1',
              status: 'pending',
              decision_options: [{ kind: 'allow_once', label_text: 'Allow once' }],
            },
          },
          seq: 42,
        },
      }),
    );
    assert.ok(hitlEvt);
    assert.equal(hitlEvt.kind, 'hitl.approval_record');
    assert.equal(hitlEvt.approvalId, 'apr-1');
    assert.equal(hitlEvt.status, 'pending');
    assert.equal(hitlEvt.decisionOptions[0]?.kind, 'allow_once');
    assert.equal(hitlEvt.seq, 42);
  });

  it('encodes hatchMetadataSync requests, enforces 60KB limit, decodes gzip RPC bodies, and parses notification/activity/identity fields', () => {
    const reqBytes = encodeHatchMetadataRequest('channel.bootstrap', {
      sections: ['identity.updated'],
    });
    const reqObj = JSON.parse(Buffer.from(reqBytes).toString('utf8')) as {
      version: number;
      type: string;
      payload: { method: string; params: { sections: string[] }; accepts_encoding: string[] };
    };
    assert.equal(reqObj.version, 1);
    assert.equal(reqObj.type, 'req');
    assert.equal(reqObj.payload.method, 'channel.bootstrap');
    assert.deepEqual(reqObj.payload.params.sections, ['identity.updated']);
    assert.deepEqual(reqObj.payload.accepts_encoding, ['gzip']);

    assert.throws(
      () =>
        encodeHatchMetadataRequest('channel.bootstrap', {
          huge: 'x'.repeat(MAX_HATCH_METADATA_SYNC_BYTES),
        }),
      /60000-byte limit/,
    );

    const wrap = (obj: Record<string, unknown>, requestId?: string): Uint8Array =>
      proto.Message.encode({
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
          aiMetadataOperation: {
            hatchMetadataSync: {
              data: Buffer.from(JSON.stringify(obj), 'utf8'),
              requestId,
            },
          },
        },
      }).finish();

    const gzipBody = zlib
      .gzipSync(Buffer.from(JSON.stringify({ approval: { approval_id: 'apr-9', status: 'approved' } }), 'utf8'))
      .toString('base64');
    const rpcRes = parseControlEventPayload(
      wrap(
        {
          version: 1,
          type: 'res',
          payload: {
            method: 'hitl.approval.decide',
            status: 'ok',
            body_encoding: 'gzip',
            body: gzipBody,
          },
        },
        'req-gz-1',
      ),
    );
    assert.ok(rpcRes && rpcRes.kind === 'rpc.response');
    assert.equal(rpcRes.method, 'hitl.approval.decide');
    assert.equal(rpcRes.requestId, 'req-gz-1');
    assert.deepEqual(rpcRes.body, { approval: { approval_id: 'apr-9', status: 'approved' } });

    const notifEvt = parseControlEventPayload(
      wrap({
        version: 1,
        type: 'event',
        payload: {
          event: 'notification',
          payload: {
            channel_notification_id: 'notif-1',
            channel_notification_type: 'approval',
            presentation: { title: 'Approval needed', body: 'Confirm action' },
          },
        },
      }),
    );
    assert.ok(notifEvt && notifEvt.kind === 'notification');
    assert.equal(notifEvt.notificationId, 'notif-1');
    assert.equal(notifEvt.title, 'Approval needed');

    const activityEvt = parseControlEventPayload(
      wrap({
        version: 1,
        type: 'event',
        payload: {
          event: 'activity.updated',
          payload: JSON.stringify({ state: 'running' }),
        },
      }),
    );
    assert.ok(activityEvt && activityEvt.kind === 'activity.updated');
    assert.deepEqual(activityEvt.payload, { state: 'running' });

    const browserEvt = parseControlEventPayload(
      wrap({
        version: 1,
        type: 'event',
        payload: { event: 'browser_task.presentation', payload: { task_id: 'bt-1' } },
      }),
    );
    assert.ok(browserEvt && browserEvt.kind === 'browser_task.presentation');
    assert.equal(browserEvt.payload.task_id, 'bt-1');

    const ideasEvt = parseControlEventPayload(
      wrap({
        version: 1,
        type: 'event',
        payload: { event: 'ideas.snapshot', payload: { cards: [] } },
      }),
    );
    assert.ok(ideasEvt && ideasEvt.kind === 'ideas.snapshot');

    const allVariantsIdentity = parseControlEventPayload(
      wrap({
        version: 1,
        type: 'event',
        payload: {
          event: 'identity.updated',
          payload: {
            name: 'Muse Full',
            avatar: {
              secure_image: {
                direct_path: '/v/t62/s',
                media_key_b64: sampleMediaKeyB64,
                mime_type: 'image/webp',
                sidecar_b64: 'U0lERUNBUg==',
              },
              secure_video_variants: [
                { variant: 'connecting', media: { direct_path: '/v/t62/v1', media_key_b64: sampleMediaKeyB64, mime_type: 'video/mp4' } },
                { variant: 'milestone_level_up', media: { direct_path: '/v/t62/v2', media_key_b64: sampleMediaKeyB64, mime_type: 'video/mp4' } },
                { variant: 'waiting_for_subagents', media: { direct_path: '/v/t62/v3', media_key_b64: sampleMediaKeyB64, mime_type: 'video/mp4' } },
              ],
            },
          },
        },
      }),
    );
    assert.ok(allVariantsIdentity && allVariantsIdentity.kind === 'identity.updated');
    assert.equal(allVariantsIdentity.avatarStatic?.sidecarBase64, 'U0lERUNBUg==');
    assert.deepEqual(Object.keys(allVariantsIdentity.avatarVideos).sort(), [
      'connecting',
      'milestone_level_up',
      'waiting_for_subagents',
    ]);

    const identityFixture = loadFixture<Record<string, unknown>>('identity-updated.json');
    const parsedId = parseControlEventPayload(wrap(identityFixture));
    assert.ok(parsedId && parsedId.kind === 'identity.updated');
    assert.equal(parsedId.name, 'Fixture Muse');
    assert.ok(parsedId.avatarStatic);
    assert.ok(parsedId.avatarVideos.idle);
  });

  it('preserves all Baileys MediaType values and rejects non-whatsapp.net URLs', () => {
    const media = extractEmbeddedMedia({
      direct_path: '/o1/v/t24/ptt',
      media_key_b64: sampleMediaKeyB64,
      media_type: 'ptt',
      mime_type: 'audio/ogg',
      url: 'https://evil.example.com/file',
    });

    assert.equal(media.length, 1);
    assert.equal(media[0]?.mediaType, 'ptt');
    assert.equal(media[0]?.url, undefined);
  });

  it('sanitizes secret keys even inside stringified JSON payloads', () => {
    const sanitized = sanitizeLogPayload({
      access_token: 'secret-token',
      nested: JSON.stringify({ media_key_b64: sampleMediaKeyB64, safe: 'ok' }),
    }) as Record<string, unknown>;

    assert.match(String(sanitized.access_token), /^<redacted:/);
    const nested = sanitized.nested as Record<string, unknown>;
    assert.match(String(nested.media_key_b64), /^<redacted:/);
    assert.equal(nested.safe, 'ok');
  });

  it('prefers jarvis_envelope.file_metadata as generated and excludes card avatars', () => {
    const fixture = loadFixture<Record<string, unknown>>('card-with-avatar.json');
    const parsed = parseRichResponsePayload(encodeRichFixture(fixture));

    assert.ok(parsed);
    assert.equal(parsed.media.length, 1);
    assert.equal(parsed.media[0]?.kind, 'generated');
    assert.equal(parsed.media[0]?.origin, 'file_metadata');
    assert.equal(parsed.media[0]?.filename, 'card_asset.png');
    assert.equal(
      parsed.media[0]?.directPath,
      '/v/t62.7118-24/fixture_card_generated.enc?ccb=11-4&oh=01_fixture&oe=69FFFFFF',
    );
  });

  it('does not propagate parent filename/mimeType/fileLength into nested direct_path media during fallback scan', () => {
    const fixture = loadFixture<Record<string, unknown>>('card-with-avatar.json');
    const withoutFileMetadata = { ...fixture, passthrough_payload: undefined };
    const parsed = parseRichResponsePayload(encodeRichFixture(withoutFileMetadata));

    assert.ok(parsed);
    assert.equal(parsed.media.length, 1);
    const avatar = parsed.media[0];
    assert.ok(avatar);
    assert.equal(avatar.kind, 'unknown');
    assert.equal(avatar.origin, 'scan');
    assert.equal(avatar.filename, undefined);
    assert.equal(avatar.fileLength, undefined);
    assert.equal(avatar.mimeType, 'application/octet-stream');
  });

  it('deduplicates media by deterministic id across chunks and repeated identity.updated events', () => {
    const chunks = loadFixture<Array<{ editMode: string; payload: Record<string, unknown> }>>(
      'stream-chunks.json',
    );
    const parsedChunks = chunks.map((chunk) => parseRichResponsePayload(encodeRichFixture(chunk.payload)));
    assert.equal(parsedChunks.length, 3);

    const firstId = parsedChunks[0]?.media[0]?.id;
    const lastId = parsedChunks[2]?.media[0]?.id;
    assert.ok(firstId);
    assert.equal(firstId, lastId);

    const duplicatedScan = extractEmbeddedMedia([
      chunks[0]?.payload,
      chunks[1]?.payload,
      chunks[2]?.payload,
    ]);
    assert.equal(duplicatedScan.length, 1);
    assert.equal(duplicatedScan[0]?.id, firstId);

    const identityFixture = loadFixture<Record<string, unknown>>('identity-updated.json');
    const encodeIdentity = (): Uint8Array =>
      proto.Message.encode({
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
          aiMetadataOperation: {
            hatchMetadataSync: {
              data: Buffer.from(JSON.stringify(identityFixture), 'utf8'),
            },
          },
        },
      }).finish();

    const evt1 = parseControlEventPayload(encodeIdentity());
    const evt2 = parseControlEventPayload(encodeIdentity());
    assert.ok(evt1 && evt1.kind === 'identity.updated');
    assert.ok(evt2 && evt2.kind === 'identity.updated');
    assert.equal(evt1.media.length, 2);
    assert.deepEqual(
      evt1.media.map((m) => ({ id: m.id, kind: m.kind, origin: m.origin })),
      evt2.media.map((m) => ({ id: m.id, kind: m.kind, origin: m.origin })),
    );
    assert.ok(evt1.media.every((m) => m.kind === 'avatar' && m.origin === 'identity'));
  });

  it('parses stringified resource metadata and stream_event_row eventName/eventPayload', () => {
    const payload = {
      response_id: 'resp-rich-meta-1',
      sections: [],
      passthrough_payload: {
        jarvis_envelope: JSON.stringify({
          stream_event_row: {
            event_name: 'delta.presentation',
            display_text: 'Shopping results',
            payload: {
              kind: 'shopping_results',
              data: { products: [{ title: 'Item A' }] },
            },
            resources: [
              {
                kind: 'web',
                uri: 'https://example.com/article',
                label: 'Example Article',
                metadata: JSON.stringify({
                  domain: 'example.com',
                  favicon_url: 'https://example.com/favicon.ico',
                }),
              },
            ],
          },
        }),
      },
    };

    const parsed = parseRichResponsePayload(encodeRichFixture(payload));
    assert.ok(parsed);
    assert.equal(parsed.eventName, 'delta.presentation');
    assert.equal(parsed.eventPayload?.kind, 'shopping_results');
    assert.equal(parsed.resources.length, 1);
    assert.deepEqual(parsed.resources[0]?.metadata, {
      domain: 'example.com',
      favicon_url: 'https://example.com/favicon.ico',
    });
  });

  it('rejects relative direct_path or malformed media_key/sha256 and redacts Uint8Array secrets and JSON arrays', () => {
    const validKey = Buffer.alloc(32, 0x07).toString('base64');
    assert.deepEqual(
      extractEmbeddedMedia({ direct_path: 'relative/no-slash.enc', media_key_b64: validKey }),
      [],
    );
    assert.deepEqual(
      extractEmbeddedMedia({ direct_path: '/v/t62/short-key.enc', media_key_b64: 'AQ==' }),
      [],
    );
    assert.deepEqual(
      extractEmbeddedMedia({
        direct_path: '/v/t62/bad-sha.enc',
        media_key_b64: validKey,
        file_sha256_b64: 'AQ==',
      }),
      [],
    );

    const sanitized = sanitizeLogPayload({
      mediaKey: new Uint8Array(32).fill(9),
      nestedArray: JSON.stringify([{ access_token: 'SECRET_TOKEN' }]),
    }) as { mediaKey: string; nestedArray: Array<{ access_token: string }> };
    assert.equal(sanitized.mediaKey, '<redacted:32bytes>');
    assert.equal(sanitized.nestedArray[0]?.access_token, '<redacted:12chars>');
  });
});
