// Suppress noisy "Closing session" logs at the stream level — MUST be first
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (typeof chunk === 'string' && chunk.includes('Closing session')) {
    return true;
  }
  return originalStdoutWrite(chunk, ...args);
};

// Remove-Item -Recurse -Force .\auth_info (If ur not getting QR)
// npm install @whiskeysockets/baileys qrcode-terminal pino

const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode-terminal');
const readline = require('readline');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const logger = pino({ level: 'silent' });
const CONTACTS_FILE = './contacts.json';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

// ---------- Contact nicknames ----------
function loadContacts() {
  if (!fs.existsSync(CONTACTS_FILE)) return {};
  try {
    const raw = fs.readFileSync(CONTACTS_FILE, 'utf-8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    cachedContacts = parsed; // keep cache in sync
    return parsed;
  } catch (err) {
    // BUG FIX: don't crash the whole process on a corrupted contacts file.
    // Back up the bad file so nothing is silently lost, and start fresh.
    console.error(`⚠️  contacts.json is corrupted (${err.message}). Backing it up and starting fresh.`);
    try {
      fs.copyFileSync(CONTACTS_FILE, `${CONTACTS_FILE}.bak-${Date.now()}`);
    } catch (_) { /* best effort */ }
    return {};
  }
}

function saveContacts(contacts) {
  // BUG FIX: atomic write (write to temp file, then rename) so a crash
  // mid-write can't corrupt/truncate contacts.json.
  const tmpFile = `${CONTACTS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(contacts, null, 2));
  fs.renameSync(tmpFile, CONTACTS_FILE);
}

function resolveNumber(input, contacts) {
  return contacts[input.toLowerCase()] || input;
}

// Module-level cache so sendMessage and upsert handler can resolve nicknames
let cachedContacts = {};

// Returns nickname for a number if saved, otherwise the number itself
function reverseResolve(number) {
  for (const [name, num] of Object.entries(cachedContacts)) {
    if (num === number) return name;
  }
  return number;
}


// ---------- Schedule tracking ----------
const schedules = [];       // { id, number, msg, sendAt, timer }
let scheduleIdCounter = 0;

// guard against starting a second concurrent messageLoop when
// connection.update fires 'open' again after a reconnect.
let loopRunning = false;

async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');

  // FIX: pin to the latest known-good WhatsApp Web protocol version.
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`Using WA v${version.join('.')}, isLatest: ${isLatest}`);

  const sock = makeWASocket({ auth: state, logger, version });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const from = msg.key.remoteJid;
      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '[non-text message]';
      // Strip @s.whatsapp.net / @lid suffix and reverse-resolve to nickname
      const fromNum = from.replace(/@.*$/, '');
      const fromLabel = reverseResolve(fromNum);
      process.stdout.write(`\n📩 ${fromLabel}: ${text}\n`);
    }
  });

  sock.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect } = update;
    if (qr) {
      console.clear();
      console.log('Scan this QR code:');
      QRCode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log('Connected!');
      // BUG FIX: never start a second concurrent messageLoop.
      if (!loopRunning) {
        loopRunning = true;
        messageLoop(sock);
      }
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut  = statusCode === DisconnectReason.loggedOut;       // 401
      const isConflict   = statusCode === 440;                              // another session took over
      const shouldReconnect = !isLoggedOut && !isConflict;

      if (isLoggedOut) {
        console.log('Logged out. Clearing session...');
        try { fs.rmSync('./auth_info', { recursive: true, force: true }); } catch (_) {}
        console.log('Session cleared. Run again to scan a new QR code.');
        process.exit(0);
      } else if (isConflict) {
        console.log('⚠️  Conflict: another WhatsApp session is already open.');
        console.log('Close the other session (browser/another terminal) and run again.');
        process.exit(1);
      } else {
        console.log(
          'Connection closed. Reason:',
          lastDisconnect?.error?.message || 'unknown',
          `(statusCode: ${statusCode}) - Reconnecting...`
        );
        startSock();
      }
    }
  });

  return sock;
}

async function sendMessage(sock, number, text) {
  const jid = `${number}@s.whatsapp.net`;
  try {
    await sock.sendMessage(jid, { text });
    console.log(`✅ ${reverseResolve(number)}: "${text}"`);
  } catch (err) {
    console.error('❌ Failed:', err.message);
  }
}

// Helper: pick a valid contact/number with re-prompt
async function pickContact(contacts) {
  while (true) {
    const raw = await ask('Enter number or nickname: ');
    const resolved = resolveNumber(raw.trim(), contacts);
    if (/^\d+$/.test(resolved)) return resolved;
    console.log(`⚠️  "${raw.trim()}" is not a saved nickname and doesn't look like a number. Try again.`);
  }
}

// Helper: normalise a phone number (auto-add country code if 10 digits)
async function normaliseNumber(raw) {
  let num = raw.trim();
  if (!/^\d+$/.test(num)) return null;
  if (num.length === 10) {
    const cc = (await ask('  Country code? (press Enter for 91): ')).trim();
    num = (cc || '91') + num;
    console.log(`  ✔ Using full number: ${num}`);
  }
  return num;
}

async function messageLoop(sock) {
  let contacts = loadContacts();

  while (true) {
    console.log('\nMake Your Choice:');
    console.log('1. Message\n2. Contacts\n3. Schedule\n4. Spam\n5. Logout');
    const choice = (await ask('\nChoose: ')).trim();

    // ── Option 1: Message ──────────────────────────────────────────────────
    if (choice === '1') {
      contacts = loadContacts();
      let currentNumber = await pickContact(contacts);

      while (true) {
        const input = await ask(`[${reverseResolve(currentNumber)}] Message ("change"/"back"): `);

        if (input.toLowerCase() === 'back') break;

        if (input.toLowerCase() === 'change') {
          contacts = loadContacts();
          currentNumber = await pickContact(contacts);
          continue;
        }

        await sendMessage(sock, currentNumber, input);
      }
    }

    // ── Option 2: Contacts ─────────────────────────────────────────────────
    else if (choice === '2') {
      while (true) {
        console.log('\nContacts:\n1. View\n2. Save\n3. Edit\n4. Delete\n5. Back');
        const sub = (await ask('\nChoose: ')).trim();

        // -- View --
        if (sub === '1') {
          contacts = loadContacts();
          const entries = Object.entries(contacts);
          if (entries.length === 0) {
            console.log('No contacts saved yet.');
          } else {
            console.log('');
            for (const [name, num] of entries) {
              console.log(`  ${name} -> ${num}`);
            }
          }
        }

        // -- Save --
        else if (sub === '2') {
          contacts = loadContacts();
          const numRaw = await ask('Number: ');
          const num = await normaliseNumber(numRaw);
          if (!num) { console.log('⚠️  Invalid number.'); continue; }
          const nickname = (await ask('Nickname: ')).trim().toLowerCase();
          if (!nickname) { console.log('⚠️  Nickname cannot be empty.'); continue; }
          contacts[nickname] = num;
          saveContacts(contacts);
          console.log(`💾 Saved "${nickname}" -> ${num}`);
        }

        // -- Edit --
        else if (sub === '3') {
          contacts = loadContacts();
          const target = (await ask('Nickname to edit: ')).trim().toLowerCase();
          if (!contacts[target]) { console.log(`⚠️  "${target}" not found.`); continue; }
          console.log(`  Current: ${target} -> ${contacts[target]}`);
          const newNickRaw = await ask('  New nickname (Enter to keep): ');
          const newNumRaw  = await ask('  New number   (Enter to keep): ');
          const newNick = newNickRaw.trim().toLowerCase() || target;
          let   newNum  = contacts[target];
          if (newNumRaw.trim()) {
            const resolved = await normaliseNumber(newNumRaw);
            if (!resolved) { console.log('⚠️  Invalid number. Edit cancelled.'); continue; }
            newNum = resolved;
          }
          if (newNick !== target) delete contacts[target];
          contacts[newNick] = newNum;
          saveContacts(contacts);
          console.log(`✏️  Updated "${newNick}" -> ${newNum}`);
        }

        // -- Delete --
        else if (sub === '4') {
          contacts = loadContacts();
          const target = (await ask('Nickname to delete: ')).trim().toLowerCase();
          if (!contacts[target]) { console.log(`⚠️  "${target}" not found.`); continue; }
          const confirm = (await ask(`  Delete "${target}" -> ${contacts[target]}? (y/n): `)).trim().toLowerCase();
          if (confirm === 'y') {
            delete contacts[target];
            saveContacts(contacts);
            console.log(`🗑️  Deleted "${target}".`);
          } else {
            console.log('Cancelled.');
          }
        }

        // -- Back --
        else if (sub === '5') {
          break;
        }

        else {
          console.log('⚠️  Invalid option.');
        }
      }
    }

    // ── Option 3: Schedule ────────────────────────────────────────────────
    else if (choice === '3') {
      while (true) {
        console.log('\nSchedule:\n1. List\n2. Add\n3. Delete\n4. Back');
        const sub = (await ask('\nChoose: ')).trim();

        // -- List --
        if (sub === '1') {
          if (schedules.length === 0) {
            console.log('No scheduled messages.');
          } else {
            console.log('');
            for (const s of schedules) {
              const t = s.sendAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
              console.log(`  [${s.id}] ${reverseResolve(s.number)} | "${s.msg}" | at ${t}`);
            }
          }
        }

        // -- Add --
        else if (sub === '2') {
          contacts = loadContacts();
          const schedNum = await pickContact(contacts);
          const schedMsg = (await ask('Message: ')).trim();
          if (!schedMsg) { console.log('⚠️  Message cannot be empty.'); continue; }

          console.log('\nWhen to send:');
          console.log('  HH:MM  → specific time today  (e.g. 20:00)');
          console.log('  Ns     → delay in seconds      (e.g. 30s)');
          console.log('  Nm     → delay in minutes      (e.g. 5m)');
          const timeInput = (await ask('When: ')).trim();

          let delayMs = null;
          const secMatch = timeInput.match(/^(\d+)s$/i);
          const minMatch = timeInput.match(/^(\d+)m$/i);
          if (secMatch) {
            delayMs = parseInt(secMatch[1]) * 1000;
          } else if (minMatch) {
            delayMs = parseInt(minMatch[1]) * 60 * 1000;
          } else {
            const timeMatch = timeInput.match(/^(\d{1,2}):(\d{2})$/);
            if (timeMatch) {
              const target = new Date();
              target.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
              if (target <= new Date()) target.setDate(target.getDate() + 1);
              delayMs = target - Date.now();
            }
          }

          if (delayMs === null || delayMs < 0) {
            console.log('⚠️  Invalid format. Use HH:MM, Ns, or Nm.');
            continue;
          }

          const sendAt = new Date(Date.now() + delayMs);
          const schedId = ++scheduleIdCounter;
          const timer = setTimeout(async () => {
            await sendMessage(sock, schedNum, schedMsg);
            // Remove from list after sending
            const idx = schedules.findIndex(s => s.id === schedId);
            if (idx !== -1) schedules.splice(idx, 1);
          }, delayMs);

          schedules.push({ id: schedId, number: schedNum, msg: schedMsg, sendAt, timer });
          const timeStr = sendAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
          console.log(`⏰ [${schedId}] Scheduled: "${schedMsg}" → ${reverseResolve(schedNum)} at ${timeStr}`);
        }

        // -- Delete --
        else if (sub === '3') {
          if (schedules.length === 0) { console.log('No scheduled messages to delete.'); continue; }
          for (const s of schedules) {
            const t = s.sendAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
            console.log(`  [${s.id}] ${reverseResolve(s.number)} | "${s.msg}" | at ${t}`);
          }
          const idRaw = (await ask('Delete ID: ')).trim();
          const delId = parseInt(idRaw);
          const idx = schedules.findIndex(s => s.id === delId);
          if (idx === -1) {
            console.log(`⚠️  No schedule with ID ${delId}.`);
          } else {
            clearTimeout(schedules[idx].timer);
            schedules.splice(idx, 1);
            console.log(`🗑️  Schedule [${delId}] cancelled.`);
          }
        }

        // -- Back --
        else if (sub === '4') {
          break;
        }

        else {
          console.log('⚠️  Invalid option.');
        }
      }
    }

    // ── Option 4: Spam ────────────────────────────────────────────────────
    else if (choice === '4') {
      contacts = loadContacts();
      const spamNum = await pickContact(contacts);
      const spamMsg = (await ask('Message text: ')).trim();
      if (!spamMsg) { console.log('⚠️  Message cannot be empty.'); continue; }

      const countRaw = (await ask('How many times: ')).trim();
      const count = parseInt(countRaw);
      if (!count || count < 1) { console.log('⚠️  Enter a valid number.'); continue; }

      const delayRaw = (await ask('Delay between messages in ms (e.g. 1000): ')).trim();
      const delayMs = parseInt(delayRaw) || 1000;

      const label = reverseResolve(spamNum);
      console.log(`\n🚨 Spamming "${spamMsg}" to ${label} ×${count} (${delayMs}ms delay)`);
      console.log('Press Ctrl+C to stop early.\n');

      let stopped = false;
      const stopHandler = () => { stopped = true; };
      process.once('SIGINT', stopHandler);

      for (let i = 1; i <= count && !stopped; i++) {
        await sendMessage(sock, spamNum, spamMsg);
        process.stdout.write(`\r  Sent ${i}/${count}`);
        if (i < count && !stopped) {
          await new Promise(r => setTimeout(r, delayMs));
        }
      }

      process.removeListener('SIGINT', stopHandler);
      console.log(stopped ? '\n🛑 Stopped.' : '\n✅ Done.');
    }

    // ── Option 5: Logout ──────────────────────────────────────────────────
    else if (choice === '5') {
      try {
        await sock.logout?.().catch(() => {});
        sock.end?.(undefined);
      } catch (_) { /* best effort */ }
      try {
        fs.rmSync('./auth_info', { recursive: true, force: true });
        console.log('Logged out. Session cleared.');
      } catch (_) { /* best effort */ }
      rl.close();
      process.exit(0);
    }

    else {
      console.log('⚠️  Invalid option. Please choose 1–5.');
    }
  }
}

startSock();