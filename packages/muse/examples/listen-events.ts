import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import { createMuseManager } from '../src/index.js';

const authDir = path.resolve(process.env.MUSE_AUTH_DIR ?? './.auth');

async function start(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
  });

  const muse = createMuseManager(sock);

  muse.on('ready', (record) => {
    console.log(`[ready] botJid=${record.botJid} entries=${record.entries.length}`);
  });

  muse.on('bootstrap', (evt) => {
    console.log(`[bootstrap] status=${evt.status} accepted=${evt.accepted.join(',')}`);
  });

  muse.on('status', (evt) => {
    console.log(`[status] [${evt.sessionId}] ${evt.activityCode}: ${evt.activityText}`);
  });

  muse.on('identity', (evt) => {
    console.log(`[identity] mediaCount=${evt.media.length}`);
  });

  muse.on('stream', (chunk) => {
    console.log(`[stream] (${chunk.editMode}) ${chunk.text}`);
  });

  muse.on('message', (msg) => {
    console.log(`[message] [${msg.sessionId ?? 'main'}] ${msg.text} (media=${msg.media.length})`);
  });

  muse.on('debug', (info) => {
    console.log(`[debug] reason=${info.reason} stanzaId=${info.stanzaId ?? '-'}`);
  });

  muse.on('error', (err) => {
    console.error('[error]', err.message);
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      const statusCode = (
        lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      )?.output?.statusCode;
      muse.destroy();
      if (statusCode === DisconnectReason.restartRequired) {
        await start();
      }
      return;
    }

    if (connection === 'open') {
      try {
        await muse.getRootSecret();
        console.log('[connected] Listening for Muse events...');
      } catch (err) {
        console.error(
          '[init error]',
          err instanceof Error ? err.message : String(err),
        );
        muse.destroy();
        sock.end(undefined);
      }
    }
  });
}

await start();
