import express from 'express';
import fs from 'fs';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  delay,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import { saveSession } from './db.js';

const router = express.Router();
const logger = pino({ level: 'silent' });
const MAX_RETRIES = 3;

function removeFile(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { recursive: true, force: true });
  } catch {}
}

function normalizePhoneNumber(value) {
  return String(value || '').replace(/\D/g, '');
}

router.get('/', async (req, res) => {
  const phoneNumber = normalizePhoneNumber(req.query.number);
  if (!phoneNumber) return res.status(400).json({ code: 'Number required' });
  if (phoneNumber.length < 8 || phoneNumber.length > 15) {
    return res.status(400).json({ code: 'Invalid phone number' });
  }

  const dirs = `./temp_pair_${phoneNumber}_${Date.now()}`;
  removeFile(dirs);

  let retryCount = 0;
  let finished = false;

  async function initiateSession() {
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch (error) {
      console.warn(`[PAIR] Could not fetch the latest Baileys version: ${error.message}`);
      // The installed library supplies a compatible default when version is omitted.
    }

    const { state, saveCreds } = await useMultiFileAuthState(dirs);
    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      ...(version ? { version } : {}),
      logger,
      // A Linux identity is important when this process runs on Linux/Docker.
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    let pairingRequested = false;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      // WhatsApp must first advertise the login challenge. Requesting the code
      // immediately after makeWASocket() can create a code the phone rejects.
      if (qr && !pairingRequested && !state.creds.registered && !finished) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(phoneNumber);
          if (!res.headersSent && !finished) {
            console.log(`[PAIR] Pairing code issued for ${phoneNumber}`);
            res.json({ code });
          }
        } catch (error) {
          console.error('[PAIR] Pairing-code request failed:', error.message);
          if (!res.headersSent) res.status(503).json({ code: 'Service Unavailable' });
          finished = true;
          removeFile(dirs);
        }
      }

      if (connection === 'open' && !finished) {
        finished = true;
        try {
          const selfJid = jidNormalizedUser(sock.user?.id || '');
          if (!selfJid) throw new Error('WhatsApp self JID was not available after linking');

          await sock.sendMessage(selfJid, {
            text: 'Successfully connected. Your session key is being generated now. Please wait a few seconds.',
          });

          // creds.update keeps state.creds current. Waiting briefly is enough
          // for the final write; the old 45-second delay made delivery look
          // broken on hosts with request/process time limits.
          await delay(5000);
          const sessionId = await saveSession(state.creds, phoneNumber);
          const sessionMsg = await sock.sendMessage(selfJid, { text: sessionId });
          await sock.sendMessage(selfJid, {
            text: '╔══════════════════════╗\n║   🔐 BLACK-MD SESSION\n╚══════════════════════╝\n\n☝️ Above is your session key.\n\n⚠️ Keep it private.\n\n📌 Paste it as your SESSION environment variable when deploying.',
          }, { quoted: sessionMsg });
          console.log(`[PAIR] Session saved and sent to ${selfJid}`);
        } catch (error) {
          console.error('[PAIR] Error saving session:', error.message);
          try {
            const selfJid = jidNormalizedUser(sock.user?.id || '');
            if (selfJid) {
              await sock.sendMessage(selfJid, {
                text: `Session generation failed: ${error.message}. Check the server database configuration and try pairing again.`,
              });
            }
          } catch (notifyError) {
            console.error('[PAIR] Could not send failure notice:', notifyError.message);
          }
        } finally {
          await delay(1000);
          sock.end?.(undefined);
          removeFile(dirs);
        }
      }

      if (connection === 'close' && !finished) {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === 401 || retryCount >= MAX_RETRIES) {
          finished = true;
          if (!res.headersSent) res.status(503).json({ code: 'WhatsApp connection closed' });
          removeFile(dirs);
          return;
        }

        retryCount += 1;
        console.warn(`[PAIR] Retrying ${retryCount}/${MAX_RETRIES}...`);
        await delay(5000);
        if (!finished) await initiateSession();
      }
    });
  }

  try {
    await initiateSession();
  } catch (error) {
    console.error('[PAIR] Session initialization failed:', error.message);
    if (!res.headersSent) res.status(503).json({ code: 'Service Unavailable' });
    removeFile(dirs);
  }
});

export default router;
