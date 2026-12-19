import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { ALL_WA_PATCH_NAMES, DEF_TAG_PREFIX, proto, type BinaryNode, type WASocket } from 'baileys';
import { createBaileysMuseHost } from '../src/baileys-host.js';

function createMockSocket() {
  const wsEmitter = new EventEmitter();
  const evEmitter = new EventEmitter();
  const sentNodes: BinaryNode[] = [];
  const queriedNodes: BinaryNode[] = [];
  const keyUpdates: Array<Record<string, unknown>> = [];
  let sessionExists = false;

  const sock = {
    authState: {
      creds: {
        me: {
          id: '5511999999999:12@s.whatsapp.net',
          lid: '10000000000001:12@lid',
        },
      },
      keys: {
        set: async (data: Record<string, unknown>) => {
          keyUpdates.push(data);
        },
      },
    },
    ws: Object.assign(wsEmitter, { isOpen: true }),
    ev: evEmitter,
    getStatus: () => 'open',
    signalRepository: {
      validateSession: async () => ({ exists: sessionExists }),
      encryptMessage: async ({ data }: { jid: string; data: Buffer }) => ({
        type: 'pkmsg' as const,
        ciphertext: new Uint8Array(data),
      }),
    },
    sendNode: async (node: BinaryNode) => {
      sentNodes.push(node);
    },
    query: async (node: BinaryNode) => {
      queriedNodes.push(node);
      return { tag: 'iq', attrs: { type: 'result' }, content: [] };
    },
    resyncAppState: async () => {},
    onUnexpectedError: () => {},
  } as unknown as WASocket;

  return {
    sock,
    wsEmitter,
    evEmitter,
    sentNodes,
    queriedNodes,
    keyUpdates,
    setSessionExists: (value: boolean) => {
      sessionExists = value;
    },
  };
}

describe('baileys-host', () => {
  it('normalizes own LID and PN JIDs and reports connection state', () => {
    const { sock } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    assert.equal(host.ownLid(), '10000000000001@lid');
    assert.equal(host.ownPn(), '5511999999999@s.whatsapp.net');
    assert.equal(host.isConnected(), true);
  });

  it('forwards @bot msmsg stanzas and stops after disposer is called', () => {
    const { sock, wsEmitter } = createMockSocket();
    const host = createBaileysMuseHost(sock);
    const received: string[] = [];

    const dispose = host.onMsmsg((stanza) => {
      received.push(`${stanza.from}:${stanza.stanzaId}:${stanza.editMode}:${stanza.targetSecretId}`);
    });

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M1', from: '1000000000000001:0@bot' },
      content: [
        { tag: 'bot', attrs: { edit: 'last', edit_target_id: 'M0' } },
        { tag: 'meta', attrs: { target_id: 'SECRET_1' } },
        { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: new Uint8Array([1, 2, 3]) },
      ],
    });

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M2', from: '5511999999999@s.whatsapp.net' },
      content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([4]) }],
    });

    dispose();

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M3', from: '1000000000000001@bot' },
      content: [{ tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: new Uint8Array([5]) }],
    });

    assert.deepEqual(received, ['1000000000000001@bot:M1:last:SECRET_1']);
  });

  it('resolves watchAck on matching TAG ack and rejects on disconnect or timeout', async () => {
    const { sock, wsEmitter, evEmitter } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    const okWatcher = host.watchAck('STZ1', 5_000);
    wsEmitter.emit(`${DEF_TAG_PREFIX}STZ1`, {
      tag: 'ack',
      attrs: { id: 'STZ1', class: 'message', phash: '2:abc' },
    });
    const attrs = await okWatcher.promise;
    assert.equal(attrs.phash, '2:abc');

    const disconnectWatcher = host.watchAck('STZ2', 5_000);
    evEmitter.emit('connection.update', { connection: 'close' });
    await assert.rejects(disconnectWatcher.promise, /Socket disconnected/);

    const timeoutWatcher = host.watchAck('STZ3', 20);
    await assert.rejects(timeoutWatcher.promise, (err: unknown) => {
      return err instanceof DOMException && err.name === 'TimeoutError';
    });
  });

  it('skips prekey fetch when bot Signal session already exists', async () => {
    const { sock, queriedNodes, setSessionExists } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    setSessionExists(true);
    await host.ensureBotSession('1000000000000001@bot');
    assert.equal(queriedNodes.length, 0);
  });

  it('intercepts SyncActionData.decode for field 89 and restores original decoder on dispose', () => {
    const { sock } = createMockSocket();
    const host = createBaileysMuseHost(sock);
    const originalDecode = proto.SyncActionData.decode;

    const dispose = host.onSyncDRootSecret(() => {});
    assert.notEqual(proto.SyncActionData.decode, originalDecode);

    dispose();
    assert.equal(proto.SyncActionData.decode, originalDecode);
  });

  it('delivers SyncD field 89 only to the host currently running resyncAppState', async () => {
    const mockA = createMockSocket();
    const mockB = createMockSocket();

    const sampleSecret = new Uint8Array(32).fill(0x5a);
    const botJid = '1000000000000001@bot';
    const indexJson = JSON.stringify(['wasa_root_secret', botJid]);
    const encodeVarint = (v: number): number[] => {
      const out: number[] = [];
      let val = v >>> 0;
      while (val >= 0x80) {
        out.push((val & 0x7f) | 0x80);
        val >>>= 7;
      }
      out.push(val);
      return out;
    };
    const encodeField = (fieldNum: number, wireType: number, payload: Uint8Array): Uint8Array => {
      const tag = encodeVarint((fieldNum << 3) | wireType);
      if (wireType === 2) {
        const len = encodeVarint(payload.length);
        return Uint8Array.from([...tag, ...len, ...payload]);
      }
      return Uint8Array.from([...tag, ...payload]);
    };
    const entryBytes = Buffer.concat([
      encodeField(1, 2, Buffer.from('SECRET_ID_WIN', 'utf8')),
      encodeField(2, 2, sampleSecret),
      encodeField(3, 0, Uint8Array.from([1])),
    ]);
    const rootSecretAction = encodeField(1, 2, entryBytes);
    const syncActionValue = encodeField(89, 2, rootSecretAction);
    const syncActionData = Buffer.concat([
      encodeField(1, 2, Buffer.from(indexJson, 'utf8')),
      encodeField(2, 2, syncActionValue),
    ]);

    mockA.sock.resyncAppState = async () => {
      proto.SyncActionData.decode(syncActionData);
    };

    const hostA = createBaileysMuseHost(mockA.sock);
    const hostB = createBaileysMuseHost(mockB.sock);

    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const ignoredB: string[] = [];

    const disposeA = hostA.onSyncDRootSecret((rec) => {
      receivedA.push(rec.botJid);
    });
    const disposeB = hostB.onSyncDRootSecret(
      (rec) => {
        receivedB.push(rec.botJid);
      },
      (rec) => {
        ignoredB.push(rec.botJid);
      },
    );

    try {
      await hostA.resyncAppState(true);
      assert.deepEqual(receivedA, [botJid]);
      assert.deepEqual(receivedB, []);
      assert.deepEqual(ignoredB, [botJid]);
    } finally {
      disposeA();
      disposeB();
    }
  });

  it('resets app-state-sync-version for WASA collections only when resyncAppState(true) is forced', async () => {
    const mock = createMockSocket();
    const host = createBaileysMuseHost(mock.sock);

    await host.resyncAppState(false);
    assert.equal(mock.keyUpdates.length, 0);

    await host.resyncAppState(true);
    assert.equal(mock.keyUpdates.length, 1);
    assert.deepEqual(mock.keyUpdates[0], {
      'app-state-sync-version': Object.fromEntries(
        ALL_WA_PATCH_NAMES.map((name) => [name, null]),
      ),
    });
  });

  it('maps ptt to audio and ptv to video when uploading media via waUploadToServer', async () => {
    const mock = createMockSocket();
    const uploadMediaTypes: string[] = [];
    (mock.sock as unknown as Record<string, unknown>).waUploadToServer = async (
      _filePath: string,
      opts: { mediaType: string },
    ) => {
      uploadMediaTypes.push(opts.mediaType);
      return {
        mediaUrl: 'https://mmg.whatsapp.net/o1/v/t62/test.enc',
        directPath: '/o1/v/t62/test.enc',
      };
    };

    const host = createBaileysMuseHost(mock.sock);
    await host.uploadMms({ bytes: new Uint8Array([1, 2, 3, 4]), mediaType: 'ptt' });
    await host.uploadMms({ bytes: new Uint8Array([5, 6, 7, 8]), mediaType: 'ptv' });
    await host.uploadMms({ bytes: new Uint8Array([9, 10, 11, 12]), mediaType: 'image' });

    assert.deepEqual(uploadMediaTypes, ['audio', 'video', 'image']);
  });

  it('supports an injected SyncActionData decoder reference without patching global proto', () => {
    const { sock } = createMockSocket();
    const globalOrig = proto.SyncActionData.decode;
    const customOrig = proto.SyncActionData.decode;
    const customSyncActionData = { decode: customOrig };

    const host = createBaileysMuseHost(sock, { syncActionData: customSyncActionData });
    const dispose = host.onSyncDRootSecret(() => {});

    assert.equal(proto.SyncActionData.decode, globalOrig);
    assert.notEqual(customSyncActionData.decode, customOrig);

    dispose();
    assert.equal(customSyncActionData.decode, customOrig);
  });
});
