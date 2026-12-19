import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import { createMuseManager } from '../src/index.js';

const authDir = path.resolve(process.env.MUSE_AUTH_DIR ?? './.auth');
const outDir = path.resolve(process.env.MUSE_OUT_DIR ?? path.join(authDir, 'downloaded-media'));
const promptText =
  process.argv.slice(2).join(' ').trim() || 'Generate a minimalist illustration of a cat';
const MAX_BYTES = 10 * 1024 * 1024;

async function start(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({ version, auth: state });
  const muse = createMuseManager(sock);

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
      try {
        const reply = await muse.ask(promptText, { timeoutMs: 90_000 });
        console.log('[reply]', reply.text);

        const generated = reply.media.filter((item) => item.kind === 'generated');
        if (generated.length === 0) {
          console.log('[media] No generated media in reply.');
          return;
        }

        fs.mkdirSync(outDir, { recursive: true });
        for (const item of generated) {
          const baseName = item.filename ? path.basename(item.filename) : 'media.bin';
          const targetPath = path.join(outDir, `${item.id.slice(0, 12)}-${baseName}`);
          const result = await muse.downloadMediaToFile(item, targetPath, {
            maxBytes: MAX_BYTES,
            verifyHash: true,
          });
          console.log(
            `[media] Saved ${result.bytesWritten} bytes (${item.mimeType}, sha256=${result.sha256.slice(0, 12)}...) -> ${targetPath}`,
          );
        }
      } finally {
        muse.destroy();
        sock.end(undefined);
      }
    }
  });
}

await start();
