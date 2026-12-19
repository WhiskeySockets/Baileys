import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { proto, unpadRandomMax16 } from 'baileys';
import { decryptWasaMessage, encryptMsmsgPayload } from '../src/crypto.js';
import type {
  IncomingMsmsgStanza,
  MmsUploadRequest,
  MuseBinaryNode,
  MuseHost,
  StanzaAckEvent,
} from '../src/host.js';
import {
  createMuseManager,
  type MuseEditMode,
  type MuseMessage,
  type MuseMessageContent,
} from '../src/manager.js';
import { createMemoryMuseKeyStore, type WasaRootSecretRecord } from '../src/store.js';

function createFakeHost() {
  let msmsgHandler: ((stanza: IncomingMsmsgStanza) => void | Promise<void>) | null = null;
  let syncDHandler: ((record: WasaRootSecretRecord) => void | Promise<void>) | null = null;
  let receiptHandler: ((receipt: StanzaAckEvent) => void) | null = null;
  let connHandler: ((connected: boolean) => void) | null = null;
  let stanzaSeq = 0;

  const sentNodes: MuseBinaryNode[] = [];
  const encryptedCalls: Array<{ jid: string; plaintext: Uint8Array }> = [];
  const uploadCalls: MmsUploadRequest[] = [];
  let resyncCalls = 0;

  const host: MuseHost = {
    ownLid: () => '10000000000001@lid',
    ownPn: () => '5511999999999@s.whatsapp.net',
    isConnected: () => true,
    generateStanzaId: () => `STZ_${++stanzaSeq}`,
    getSignedDeviceIdentity: () => new Uint8Array([9, 8, 7]),
    ensureBotSession: async () => {},
    hasSignalSession: async (jid) => jid === '10000000000001@lid',
    encryptSignal: async (jid, paddedProtoBytes) => {
      encryptedCalls.push({ jid, plaintext: paddedProtoBytes });
      return {
        type: jid.endsWith('@bot') ? 'pkmsg' : 'msg',
        ciphertext: paddedProtoBytes,
      };
    },
    sendNode: async (node) => {
      sentNodes.push(node);
    },
    query: async () => ({ tag: 'iq', attrs: { type: 'result' } }),
    watchAck: (stanzaId) => ({
      promise: Promise.resolve({ id: stanzaId, class: 'message' }),
      cancel: () => {},
    }),
    resyncAppState: async () => {
      resyncCalls += 1;
    },
    downloadMms: async () => new Uint8Array([1, 2, 3]),
    downloadMmsStream: async () => Readable.from([Buffer.from([1, 2, 3])]),
    uploadMms: async (request) => {
      uploadCalls.push(request);
      return {
        mediaUrl: `https://mmg.whatsapp.net/o1/v/t24/${request.mediaType}`,
        directPath: `/o1/v/t24/${request.mediaType}`,
        mediaKey: new Uint8Array(32).fill(0x31),
        fileSha256: new Uint8Array(32).fill(0x32),
        fileEncSha256: new Uint8Array(32).fill(0x33),
        fileLength: request.bytes.length,
        mediaKeyTimestamp: 1700000000,
      };
    },
    onMsmsg: (handler) => {
      msmsgHandler = handler;
      return () => {
        msmsgHandler = null;
      };
    },
    onSyncDRootSecret: (handler) => {
      syncDHandler = handler;
      return () => {
        syncDHandler = null;
      };
    },
    onReceipt: (handler) => {
      receiptHandler = handler;
      return () => {
        receiptHandler = null;
      };
    },
    onConnectionChange: (handler) => {
      connHandler = handler;
      return () => {
        connHandler = null;
      };
    },
  };

  return {
    host,
    sentNodes,
    encryptedCalls,
    uploadCalls,
    getResyncCalls: () => resyncCalls,
    emitSyncD: (record: WasaRootSecretRecord) => syncDHandler?.(record),
    emitMsmsg: (stanza: IncomingMsmsgStanza) => msmsgHandler?.(stanza),
    emitReceipt: (receipt: StanzaAckEvent) => receiptHandler?.(receipt),
    emitConnection: (connected: boolean) => connHandler?.(connected),
    hasListeners: () => Boolean(msmsgHandler || syncDHandler || receiptHandler || connHandler),
  };
}

describe('manager', () => {
  const botJid = '1000000000000001@bot';
  const selfLid = '10000000000001@lid';
  const rootSecret = new Uint8Array(crypto.randomBytes(32));
  const rootRecord: WasaRootSecretRecord = {
    botJid,
    updatedAtMs: Date.now(),
    entries: [{ id: 'ROOT_STANZA_1', secret: rootSecret, epoch: '1', status: 1 }],
  };

  it('persists SyncD root_secret, emits ready, and sends asymmetric fan-out without tombstone', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    const muse = createMuseManager(fake.host, { store });

    const readyEvents: WasaRootSecretRecord[] = [];
    muse.on('ready', (rec) => readyEvents.push(rec));

    await fake.emitSyncD(rootRecord);
    assert.equal(readyEvents.length, 1);

    const sent = await muse.sendText('hello muse');
    assert.equal(sent.stanzaId, 'STZ_1');
    assert.equal(sent.botJid, botJid);
    assert.equal(fake.sentNodes.length, 1);

    const stanza = fake.sentNodes[0];
    assert.equal(stanza?.tag, 'message');
    assert.equal(stanza?.attrs.to, botJid);

    const children = Array.isArray(stanza?.content) ? stanza.content : [];
    const deviceIdentityNode = children.find((c) => c.tag === 'device-identity');
    assert.ok(deviceIdentityNode);

    const botCall = fake.encryptedCalls.find((c) => c.jid === botJid);
    const selfCall = fake.encryptedCalls.find((c) => c.jid === selfLid);
    assert.ok(botCall);
    assert.ok(selfCall);

    const botOuter = proto.Message.decode(unpadRandomMax16(botCall.plaintext));
    assert.ok(botOuter.secretEncryptedMessage);
    assert.equal(botOuter.secretEncryptedMessage.targetMessageKey?.id, 'ROOT_STANZA_1');

    const innerBytes = decryptWasaMessage({
      rootSecret,
      stanzaId: sent.stanzaId,
      senderLidJid: selfLid,
      botJid,
      encIv: botOuter.secretEncryptedMessage.encIv!,
      encPayload: botOuter.secretEncryptedMessage.encPayload!,
    });
    const innerMsg = proto.Message.decode(innerBytes);
    assert.equal(innerMsg.conversation, 'hello muse');
    assert.ok(innerMsg.messageContextInfo?.botMetadata?.capabilityMetadata?.capabilities?.length);

    const selfOuter = proto.Message.decode(unpadRandomMax16(selfCall.plaintext));
    assert.equal(selfOuter.deviceSentMessage?.destinationJid, botJid);
    assert.equal(selfOuter.deviceSentMessage?.message?.conversation, 'hello muse');

    muse.destroy();
    assert.equal(fake.hasListeners(), false);
  });

  it('streams status and chunks and resolves ask() on final msmsg reply', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const statuses: string[] = [];
    const streamChunks: string[] = [];
    muse.on('status', (evt) => statuses.push(evt.activityCode));
    muse.on('stream', (chunk) => streamChunks.push(chunk.text));

    const askPromise = muse.ask('ping', { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const statusProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: Buffer.from(
              JSON.stringify({
                version: 1,
                type: 'event',
                payload: {
                  event: 'agent.status',
                  payload: {
                    activity_code: 'working',
                    activity_text: 'Thinking',
                    agent_id: 'agent-1',
                    session_id: 'sess-1',
                    is_thread: false,
                  },
                },
              }),
              'utf8',
            ),
          },
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_STATUS',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_STATUS',
        senderLidJid: selfLid,
        botJid,
        plaintext: statusProto,
      }),
    });

    const chunkProto = proto.Message.encode({
      richResponseMessage: {
        unifiedResponse: {
          data: Buffer.from(
            JSON.stringify({
              response_id: 'resp-1',
              sections: [{ view_model: { primitive: { text: 'Po' } } }],
            }),
            'utf8',
          ),
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_CHUNK_1',
      from: botJid,
      editMode: 'first',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_CHUNK_1',
        senderLidJid: selfLid,
        botJid,
        plaintext: chunkProto,
      }),
    });

    const finalProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        editedMessage: {
          richResponseMessage: {
            unifiedResponse: {
              data: Buffer.from(
                JSON.stringify({
                  response_id: 'resp-1',
                  sections: [{ view_model: { primitive: { text: 'Pong!' } } }],
                }),
                'utf8',
              ),
            },
          },
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_CHUNK_2',
      from: botJid,
      editMode: 'last',
      editTargetId: 'IN_CHUNK_1',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_CHUNK_2',
        senderLidJid: selfLid,
        botJid,
        plaintext: finalProto,
      }),
    });

    const reply = await askPromise;
    assert.equal(reply.text, 'Pong!');
    assert.equal(reply.isFinal, true);
    assert.deepEqual(statuses, ['working']);
    assert.deepEqual(streamChunks, ['Po']);

    muse.destroy();
  });

  it('rejects pending ask() on destroy()', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const pendingA = muse.ask('hello 1', { timeoutMs: 5_000 });
    const pendingB = muse.ask('hello 2', { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    muse.destroy();

    await assert.rejects(pendingA, /MuseManager destroyed/);
    await assert.rejects(pendingB, /MuseManager destroyed/);
  });

  it('serializes concurrent ask() calls per botJid so each receives its own reply', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const emitReply = async (id: string, text: string): Promise<void> => {
      const replyProto = proto.Message.encode({
        richResponseMessage: {
          unifiedResponse: {
            data: Buffer.from(
              JSON.stringify({
                response_id: `resp-${id}`,
                sections: [{ view_model: { primitive: { text } } }],
              }),
              'utf8',
            ),
          },
        },
      }).finish();
      await fake.emitMsmsg({
        stanzaId: id,
        from: botJid,
        editMode: 'full',
        editTargetId: '',
        encBytes: encryptMsmsgPayload({
          rootSecret,
          stanzaId: id,
          senderLidJid: selfLid,
          botJid,
          plaintext: replyProto,
        }),
      });
    };

    const p1 = muse.ask('first question', { timeoutMs: 5_000 });
    const p2 = muse.ask('second question', { timeoutMs: 5_000 });

    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(fake.sentNodes.length, 1);

    await emitReply('REPLY_1', 'answer one');
    const r1 = await p1;
    assert.equal(r1.text, 'answer one');

    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(fake.sentNodes.length, 2);

    await emitReply('REPLY_2', 'answer two');
    const r2 = await p2;
    assert.equal(r2.text, 'answer two');

    muse.destroy();
  });

  it('isolates sendText failures so a failed ask() does not reject another queued ask()', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });

    let sendCount = 0;
    const origSendNode = fake.host.sendNode;
    fake.host.sendNode = async (node) => {
      sendCount += 1;
      if (sendCount === 1) {
        throw new Error('transient network error');
      }
      await origSendNode(node);
    };

    const muse = createMuseManager(fake.host, { store });

    const failedAsk = muse.ask('will fail', { timeoutMs: 5_000 });
    const succeededAsk = muse.ask('will succeed', { timeoutMs: 5_000 });

    await assert.rejects(failedAsk, /transient network error/);
    await new Promise((resolve) => setTimeout(resolve, 15));

    const replyProto = proto.Message.encode({
      richResponseMessage: {
        unifiedResponse: {
          data: Buffer.from(
            JSON.stringify({
              response_id: 'resp-ok',
              sections: [{ view_model: { primitive: { text: 'second ok' } } }],
            }),
            'utf8',
          ),
        },
      },
    }).finish();
    await fake.emitMsmsg({
      stanzaId: 'REPLY_OK',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'REPLY_OK',
        senderLidJid: selfLid,
        botJid,
        plaintext: replyProto,
      }),
    });

    const reply = await succeededAsk;
    assert.equal(reply.text, 'second ok');
    muse.destroy();
  });

  it('runs 20 ask() calls without triggering MaxListenersExceededWarning', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);

    try {
      const promises: Array<Promise<{ text: string }>> = [];
      for (let i = 0; i < 20; i += 1) {
        promises.push(muse.ask(`q-${i}`, { timeoutMs: 5_000 }));
      }
      assert.equal(muse.listenerCount('message'), 0);

      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const replyProto = proto.Message.encode({
          richResponseMessage: {
            unifiedResponse: {
              data: Buffer.from(
                JSON.stringify({
                  response_id: `resp-${i}`,
                  sections: [{ view_model: { primitive: { text: `a-${i}` } } }],
                }),
                'utf8',
              ),
            },
          },
        }).finish();
        await fake.emitMsmsg({
          stanzaId: `IN_${i}`,
          from: botJid,
          editMode: 'full',
          editTargetId: '',
          encBytes: encryptMsmsgPayload({
            rootSecret,
            stanzaId: `IN_${i}`,
            senderLidJid: selfLid,
            botJid,
            plaintext: replyProto,
          }),
        });
      }

      const results = await Promise.all(promises);
      assert.equal(results.length, 20);
      assert.equal(results[19]?.text, 'a-19');
      assert.equal(
        warnings.filter((w) => w.name === 'MaxListenersExceededWarning').length,
        0,
      );
    } finally {
      process.off('warning', onWarning);
      muse.destroy();
    }
  });

  it('emits sanitized debug events for every msmsg drop reason instead of silently dropping', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    const muse = createMuseManager(fake.host, { store });

    const debugEvents: Array<{ reason: string; stanzaId?: string; detail?: unknown }> = [];
    muse.on('debug', (evt) => {
      debugEvents.push(evt);
    });

    await fake.emitMsmsg({
      stanzaId: 'DROP_NO_SECRET',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: new Uint8Array([1, 2, 3]),
    });

    await store.set({ 'wasa-root-secret': { default: rootRecord } });

    const origOwnLid = fake.host.ownLid;
    const origOwnPn = fake.host.ownPn;
    fake.host.ownLid = () => undefined;
    fake.host.ownPn = () => undefined;
    await fake.emitMsmsg({
      stanzaId: 'DROP_NO_SELF',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: new Uint8Array([1, 2, 3]),
    });
    fake.host.ownLid = origOwnLid;
    fake.host.ownPn = origOwnPn;

    await fake.emitMsmsg({
      stanzaId: 'DROP_DECRYPT',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: new Uint8Array([1, 2, 3, 4]),
    });

    await fake.emitMsmsg({
      stanzaId: 'DROP_PARSE',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'DROP_PARSE',
        senderLidJid: selfLid,
        botJid,
        plaintext: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]),
      }),
    });

    const unknownControlProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: Buffer.from(
              JSON.stringify({
                version: 1,
                type: 'unexpected',
                secret_token: 'super-secret-value',
              }),
              'utf8',
            ),
          },
        },
      },
    }).finish();
    await fake.emitMsmsg({
      stanzaId: 'DROP_UNKNOWN_CTRL',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'DROP_UNKNOWN_CTRL',
        senderLidJid: selfLid,
        botJid,
        plaintext: unknownControlProto,
      }),
    });

    const noPayloadProto = proto.Message.encode({
      conversation: 'plain non-rich message',
    }).finish();
    await fake.emitMsmsg({
      stanzaId: 'DROP_NO_PAYLOAD',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'DROP_NO_PAYLOAD',
        senderLidJid: selfLid,
        botJid,
        plaintext: noPayloadProto,
      }),
    });

    assert.deepEqual(
      debugEvents.map((e) => [e.stanzaId, e.reason]),
      [
        ['DROP_NO_SECRET', 'no_root_secret'],
        ['DROP_NO_SELF', 'no_self_jid'],
        ['DROP_DECRYPT', 'decrypt_failed'],
        ['DROP_PARSE', 'parse_failed'],
        ['DROP_UNKNOWN_CTRL', 'unknown_control_event'],
        ['DROP_NO_PAYLOAD', 'no_payload'],
      ],
    );

    const unknownCtrlDetail = debugEvents[4]?.detail as Record<string, unknown>;
    assert.match(String(unknownCtrlDetail.secret_token), /^<redacted:/);

    muse.destroy();
  });

  it('namespaces root secrets per account JID in a shared store and supports legacy default fallback', async () => {
    const sharedStore = createMemoryMuseKeyStore();

    const fakeA = createFakeHost();
    fakeA.host.ownLid = () => '10000000000001@lid';
    const fakeB = createFakeHost();
    fakeB.host.ownLid = () => '20000000000002@lid';

    const recordA: WasaRootSecretRecord = {
      botJid: '1000000000000001@bot',
      entries: [{ id: 'SEC_A', secret: new Uint8Array(32).fill(0x11), epoch: '1', status: 1 }],
      updatedAtMs: Date.now(),
    };
    const recordB: WasaRootSecretRecord = {
      botJid: '2000000000000002@bot',
      entries: [{ id: 'SEC_B', secret: new Uint8Array(32).fill(0x22), epoch: '1', status: 1 }],
      updatedAtMs: Date.now(),
    };

    const museA = createMuseManager(fakeA.host, { store: sharedStore });
    const museB = createMuseManager(fakeB.host, { store: sharedStore });

    await fakeA.emitSyncD(recordA);
    await fakeB.emitSyncD(recordB);

    const gotA = await museA.getRootSecret({ resyncIfMissing: false });
    const gotB = await museB.getRootSecret({ resyncIfMissing: false });
    assert.equal(gotA.botJid, recordA.botJid);
    assert.equal(gotB.botJid, recordB.botJid);

    const legacyStore = createMemoryMuseKeyStore();
    await legacyStore.set({ 'wasa-root-secret': { default: recordA } });
    const fakeC = createFakeHost();
    fakeC.host.ownLid = () => '30000000000003@lid';
    const museC = createMuseManager(fakeC.host, { store: legacyStore });
    const migrated = await museC.getRootSecret({ resyncIfMissing: false });
    assert.equal(migrated.botJid, recordA.botJid);

    museA.destroy();
    museB.destroy();
    museC.destroy();
  });

  it('emits Baileys-style muse.ev events in parallel with legacy events and streams via askStream()', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const upserts: MuseMessage[] = [];
    const updates: MuseMessage[] = [];
    const legacyMessages: string[] = [];
    const legacyStreams: string[] = [];
    const agentStatuses: string[] = [];
    const agentIdentities: number[] = [];
    const connUpdates: boolean[] = [];

    muse.ev.on('messages.upsert', ({ messages, type }) => {
      assert.equal(type, 'notify');
      upserts.push(...messages);
    });
    muse.ev.on('messages.update', (msgs) => {
      updates.push(...msgs);
    });
    muse.ev.on('agent.status', (evt) => {
      agentStatuses.push(evt.activityCode);
    });
    muse.ev.on('agent.identity', (evt) => {
      agentIdentities.push(evt.media.length);
    });
    muse.ev.on('connection.update', ({ connected }) => {
      connUpdates.push(connected);
    });

    muse.on('message', (msg) => {
      const mode: MuseEditMode = msg.editMode;
      assert.ok(mode === 'last' || mode === 'full');
      legacyMessages.push(msg.text);
    });
    muse.on('stream', (msg) => {
      legacyStreams.push(msg.text);
    });

    const content: MuseMessageContent = { text: 'direct sendMessage' };
    const sent = await muse.sendMessage(content);
    assert.equal(sent.botJid, botJid);

    const streamed: MuseMessage[] = [];
    const streamTask = (async () => {
      for await (const chunk of muse.askStream('tell me a story', { timeoutMs: 5_000 })) {
        streamed.push(chunk);
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 15));

    const statusProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: Buffer.from(
              JSON.stringify({
                version: 1,
                type: 'event',
                payload: {
                  event: 'agent.status',
                  payload: { activity_code: 'thinking', activity_text: 'Thinking' },
                },
              }),
              'utf8',
            ),
          },
        },
      },
    }).finish();
    await fake.emitMsmsg({
      stanzaId: 'EV_STATUS',
      from: botJid,
      editMode: '',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'EV_STATUS',
        senderLidJid: selfLid,
        botJid,
        plaintext: statusProto,
      }),
    });

    const identityProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: Buffer.from(
              JSON.stringify({
                version: 1,
                type: 'event',
                payload: {
                  event: 'identity.updated',
                  payload: {
                    avatar: {
                      secure_image: {
                        direct_path: '/v/t62/ev_avatar',
                        media_key_b64: Buffer.alloc(32, 7).toString('base64'),
                        mime_type: 'image/webp',
                      },
                    },
                  },
                },
              }),
              'utf8',
            ),
          },
        },
      },
    }).finish();
    await fake.emitMsmsg({
      stanzaId: 'EV_ID',
      from: botJid,
      editMode: '',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'EV_ID',
        senderLidJid: selfLid,
        botJid,
        plaintext: identityProto,
      }),
    });

    const emitChunk = async (id: string, editMode: string, text: string): Promise<void> => {
      const p = proto.Message.encode({
        richResponseMessage: {
          unifiedResponse: {
            data: Buffer.from(
              JSON.stringify({
                response_id: 'resp-ev-1',
                sections: [{ view_model: { primitive: { text } } }],
              }),
              'utf8',
            ),
          },
        },
      }).finish();
      await fake.emitMsmsg({
        stanzaId: id,
        from: botJid,
        editMode,
        editTargetId: 'EV_C1',
        encBytes: encryptMsmsgPayload({
          rootSecret,
          stanzaId: id,
          senderLidJid: selfLid,
          botJid,
          plaintext: p,
        }),
      });
    };

    await emitChunk('EV_C1', 'first', 'Once');
    await emitChunk('EV_C2', 'inner', 'Once upon');
    await emitChunk('EV_C3', 'last', 'Once upon a time.');

    await streamTask;

    fake.emitConnection(true);
    fake.emitConnection(false);

    assert.deepEqual(
      streamed.map((m) => [m.status, m.text, m.key.fromMe]),
      [
        ['streaming', 'Once', false],
        ['streaming', 'Once upon', false],
        ['final', 'Once upon a time.', false],
      ],
    );
    assert.deepEqual(
      updates.map((m) => m.text),
      legacyStreams,
    );
    assert.deepEqual(
      upserts.map((m) => m.text),
      legacyMessages,
    );
    assert.deepEqual(agentStatuses, ['thinking']);
    assert.deepEqual(agentIdentities, [1]);
    assert.deepEqual(connUpdates, [true, false]);

    muse.destroy();
  });

  it('uploads and sends outbound image, document, audio/ptt, and video wrapped in WASA and deviceSentMessage', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    await muse.sendMessage({
      image: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]),
      mimetype: 'image/png',
      caption: 'describe this',
      width: 64,
      height: 64,
    });

    await muse.sendMessage({
      document: new Uint8Array(Buffer.from('secret-doc-content', 'utf8')),
      mimetype: 'text/plain',
      fileName: 'note.txt',
      caption: 'read this',
    });

    await muse.sendMessage({
      audio: new Uint8Array([0x4f, 0x67, 0x67, 0x53]),
      ptt: true,
      seconds: 3,
    });

    await muse.sendMessage({
      video: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      caption: 'clip',
      seconds: 5,
    });

    await muse.sendMessage({
      sticker: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      isAnimated: false,
      width: 512,
      height: 512,
    });

    await muse.sendMessage({
      ptv: new Uint8Array([0x00, 0x00, 0x00, 0x20]),
      seconds: 4,
    });

    assert.deepEqual(
      fake.uploadCalls.map((u) => u.mediaType),
      ['image', 'document', 'ptt', 'video', 'sticker', 'ptv'],
    );
    assert.equal(fake.sentNodes.length, 6);
    for (const node of fake.sentNodes) {
      assert.equal(node.attrs.type, 'media');
    }

    const firstBotCall = fake.encryptedCalls[0];
    const firstOwnCall = fake.encryptedCalls[1];
    assert.ok(firstBotCall && firstOwnCall);
    assert.equal(firstBotCall.jid, botJid);
    assert.equal(firstOwnCall.jid, selfLid);

    const botOuter = proto.Message.decode(unpadRandomMax16(firstBotCall.plaintext));
    assert.ok(botOuter.secretEncryptedMessage?.encIv);
    assert.ok(botOuter.secretEncryptedMessage?.encPayload);

    const innerBytes = decryptWasaMessage({
      rootSecret,
      stanzaId: fake.sentNodes[0]!.attrs.id!,
      senderLidJid: selfLid,
      botJid,
      encIv: botOuter.secretEncryptedMessage.encIv,
      encPayload: botOuter.secretEncryptedMessage.encPayload,
    });
    const innerMsg = proto.Message.decode(innerBytes);
    assert.equal(innerMsg.imageMessage?.mimetype, 'image/png');
    assert.equal(innerMsg.imageMessage?.caption, 'describe this');
    assert.equal(innerMsg.imageMessage?.directPath, '/o1/v/t24/image');
    assert.ok(innerMsg.messageContextInfo?.botMetadata?.capabilityMetadata?.capabilities?.length);

    const ownOuter = proto.Message.decode(unpadRandomMax16(firstOwnCall.plaintext));
    assert.equal(ownOuter.deviceSentMessage?.destinationJid, botJid);
    assert.equal(ownOuter.deviceSentMessage?.message?.imageMessage?.caption, 'describe this');
    assert.equal(ownOuter.secretEncryptedMessage, null);

    await assert.rejects(
      muse.sendMessage({
        document: new Uint8Array([1, 2, 3]),
        mimetype: 'application/vnd.android.package-archive',
        fileName: 'bad.apk',
      }),
      /is blocked/,
    );

    muse.destroy();
  });

  it('sends WASA-encrypted hatchMetadataSync RPCs, correlates by requestId, and resolves fetchIdentity/HITL', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const hitlIds: string[] = [];
    const notifTitles: string[] = [];
    muse.on('hitl', (evt) => hitlIds.push(evt.approvalId));
    muse.on('notification', (evt) => {
      if (evt.title) {
        notifTitles.push(evt.title);
      }
    });

    const emitControl = async (
      stanzaId: string,
      obj: Record<string, unknown>,
      requestId?: string,
    ): Promise<void> => {
      const p = proto.Message.encode({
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
      await fake.emitMsmsg({
        stanzaId,
        from: botJid,
        editMode: '',
        editTargetId: '',
        encBytes: encryptMsmsgPayload({
          rootSecret,
          stanzaId,
          senderLidJid: selfLid,
          botJid,
          plaintext: p,
        }),
      });
    };

    const identityPromise = muse.fetchIdentity({ timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(fake.encryptedCalls.length, 1);
    assert.equal(fake.encryptedCalls[0]?.jid, botJid);
    const botOuter = proto.Message.decode(unpadRandomMax16(fake.encryptedCalls[0]!.plaintext));
    assert.ok(botOuter.secretEncryptedMessage?.encIv && botOuter.secretEncryptedMessage?.encPayload);
    const rpcInner = proto.Message.decode(
      decryptWasaMessage({
        rootSecret,
        stanzaId: fake.sentNodes[0]!.attrs.id!,
        senderLidJid: selfLid,
        botJid,
        encIv: botOuter.secretEncryptedMessage.encIv,
        encPayload: botOuter.secretEncryptedMessage.encPayload,
      }),
    );
    const sentSync = rpcInner.protocolMessage?.aiMetadataOperation?.hatchMetadataSync;
    assert.ok(sentSync?.requestId);
    assert.ok(sentSync?.data);
    const sentJson = JSON.parse(Buffer.from(sentSync.data).toString('utf8')) as {
      type: string;
      payload: { method: string; params: { sections: string[] } };
    };
    assert.equal(sentJson.type, 'req');
    assert.equal(sentJson.payload.method, 'channel.bootstrap');
    assert.deepEqual(sentJson.payload.params.sections, ['identity.updated']);

    await emitControl(
      'RPC_RES_1',
      {
        version: 1,
        type: 'res',
        payload: {
          method: 'channel.bootstrap',
          status: 'ok',
          body: { accepted: ['identity.updated'] },
        },
      },
      sentSync.requestId,
    );

    await emitControl('EVT_ID_1', {
      version: 1,
      type: 'event',
      payload: {
        event: 'identity.updated',
        payload: {
          name: 'Muse Agent',
          avatar: {
            secure_image: {
              direct_path: '/v/t62/static',
              media_key_b64: Buffer.alloc(32, 3).toString('base64'),
              mime_type: 'image/webp',
            },
            secure_video_variants: [
              {
                variant: 'working',
                media: {
                  direct_path: '/v/t62/working',
                  media_key_b64: Buffer.alloc(32, 4).toString('base64'),
                  mime_type: 'video/mp4',
                },
              },
            ],
          },
        },
      },
    });

    const identity = await identityPromise;
    assert.equal(identity.name, 'Muse Agent');
    assert.ok(identity.avatarStatic);
    assert.ok(identity.avatarVideos.working);

    const decidePromise = muse.decideApproval(
      { approvalId: 'apr-42', decision: 'allow_once' },
      { timeoutMs: 5_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    const decideOuter = proto.Message.decode(unpadRandomMax16(fake.encryptedCalls[1]!.plaintext));
    const decideInner = proto.Message.decode(
      decryptWasaMessage({
        rootSecret,
        stanzaId: fake.sentNodes[1]!.attrs.id!,
        senderLidJid: selfLid,
        botJid,
        encIv: decideOuter.secretEncryptedMessage!.encIv!,
        encPayload: decideOuter.secretEncryptedMessage!.encPayload!,
      }),
    );
    const decideReqId = decideInner.protocolMessage?.aiMetadataOperation?.hatchMetadataSync?.requestId;
    assert.ok(decideReqId);

    await emitControl(
      'RPC_RES_2',
      {
        version: 1,
        type: 'res',
        payload: {
          method: 'hitl.approval.decide',
          status: 'ok',
          body: { approval: { approval_id: 'apr-42', decision: 'allow_once', status: 'approved' } },
        },
      },
      decideReqId,
    );

    const decideRes = await decidePromise;
    assert.equal(decideRes.status, 'ok');
    assert.equal((decideRes.body?.approval as Record<string, unknown>)?.status, 'approved');

    await emitControl('EVT_HITL_1', {
      version: 1,
      type: 'event',
      payload: { event: 'hitl.approval_record', payload: { approval_id: 'apr-99', status: 'pending' } },
    });
    await emitControl('EVT_NOTIF_1', {
      version: 1,
      type: 'event',
      payload: { event: 'notification', payload: { presentation: { title: 'Heads up' } } },
    });

    assert.deepEqual(hitlIds, ['apr-99']);
    assert.deepEqual(notifTitles, ['Heads up']);

    muse.destroy();
  });

  it('ignores delta.presentation as terminal in ask() and askStream() while emitting all messages', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const emitRich = async (
      stanzaId: string,
      eventName: string,
      displayText: string,
    ): Promise<void> => {
      const unified = {
        response_id: `resp-${stanzaId}`,
        sections: [{ view_model: { primitive: { text: displayText } } }],
        passthrough_payload: {
          jarvis_envelope: JSON.stringify({
            stream_event_row: {
              event_name: eventName,
              display_text: displayText,
              payload:
                eventName === 'delta.presentation'
                  ? { kind: 'shopping_results', data: { products: [] } }
                  : undefined,
            },
          }),
        },
      };
      const plaintext = proto.Message.encode({
        richResponseMessage: {
          unifiedResponse: {
            data: Buffer.from(JSON.stringify(unified), 'utf8'),
          },
        },
      }).finish();
      const encBytes = encryptMsmsgPayload({
        rootSecret,
        stanzaId,
        botJid,
        senderLidJid: selfLid,
        plaintext,
      });
      await fake.emitMsmsg({
        stanzaId,
        from: botJid,
        editMode: 'full',
        editTargetId: '',
        encBytes,
      });
    };

    const emittedEvents: string[] = [];
    muse.on('message', (msg) => {
      emittedEvents.push(`${msg.eventName}:${msg.text}`);
    });

    const askPromise = muse.ask('Find phones', { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    await emitRich('SHOP_CARD_1', 'delta.presentation', 'Product cards');
    await emitRich('SHOP_TEXT_1', 'message.assistant', 'Here are the top 3 phones.');

    const reply = await askPromise;
    assert.equal(reply.eventName, 'message.assistant');
    assert.equal(reply.text, 'Here are the top 3 phones.');
    assert.deepEqual(emittedEvents, [
      'delta.presentation:Product cards',
      'message.assistant:Here are the top 3 phones.',
    ]);

    const streamChunks: Array<{ status: string; text: string }> = [];
    const streamTask = (async () => {
      for await (const chunk of muse.askStream('Find laptops', { timeoutMs: 5_000 })) {
        streamChunks.push({ status: chunk.status, text: chunk.text });
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 15));
    await emitRich('LAPTOP_CARD_1', 'delta.presentation', 'Laptop cards');
    await emitRich('LAPTOP_TEXT_1', 'message.assistant', 'Here are the best laptops.');
    await streamTask;

    assert.deepEqual(streamChunks, [
      { status: 'streaming', text: 'Laptop cards' },
      { status: 'final', text: 'Here are the best laptops.' },
    ]);

    muse.destroy();
  });
});
