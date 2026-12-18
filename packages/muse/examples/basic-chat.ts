import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import { createMuseManager } from '../src/index.js';

const authDir = path.resolve(process.env.MUSE_AUTH_DIR ?? './.auth');
const promptText = process.argv.slice(2).join(' ').trim() || 'Hello! Reply in one short sentence.';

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

  muse.ev.on('agent.status', (evt) => {
    console.log(`[status] [${evt.sessionId}] ${evt.activityCode}: ${evt.activityText}`);
  });

  muse.on('error', (err) => {
    console.error('[muse error]', err.message);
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
      console.log('[connected] Asking Muse:', promptText);
      try {
        for await (const chunk of muse.askStream(promptText, { timeoutMs: 60_000 })) {
          console.log(`[${chunk.status}]`, chunk.text);
          if (chunk.status === 'final' && chunk.media.length > 0) {
            console.log(
              '[media]',
              chunk.media.map((m) => `${m.kind}:${m.mimeType}:${m.id.slice(0, 12)}`).join(', '),
            );
          }
        }
      } finally {
        muse.destroy();
        sock.end(undefined);
      }
    }
  });
}

await start();
