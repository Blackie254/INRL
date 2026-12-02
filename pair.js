import express from 'express';
import fs from 'fs';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  delay,
  makeCacheableSignalKeyStore,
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
          await sock.sendMessage(sock.user.id, {
            text: '🔄 Successfully connected! Your session is being generated...\n\n⏳ Please wait 40–50 seconds — do not close this chat.',
          });
          await delay(45000);
          const creds = JSON.parse(fs.readFileSync(`${dirs}/creds.json`, 'utf8'));
          const sessionId = await saveSession(creds, phoneNumber);
          const sessionMsg = await sock.sendMessage(sock.user.id, { text: sessionId });
          await sock.sendMessage(sock.user.id, {
            text: '╔══════════════════════╗\n║   🔐 BLACK-MD SESSION\n╚══════════════════════╝\n\n☝️ Above is your session key.\n\n⚠️ Keep it private.\n\n📌 Paste it as your SESSION environment variable when deploying.',
          }, { quoted: sessionMsg });
          console.log(`[PAIR] Session saved for ${phoneNumber}`);
        } catch (error) {
          console.error('[PAIR] Error saving session:', error.message);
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
