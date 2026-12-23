// ─────────────────────────────────────────────────────────────────────────────
// BOT TELEMETRY — status + admin controls through the SHARED Neon database
//
//   Heartbeat : upsert bot_status every 30s (read by the admin dashboard)
//   Controls  : claim bot_control every 15s → execute → report back
//   Registry  : auto-detect bot_commands changes every 15s → re-import
//
// No HTTP API, no keys — the bot and the website share the same database.
//
// Supported control actions:
//   sync      → force a command registry import from bot_commands
//   broadcast → send a message to all groups of every WhatsApp session
//   botname   → update the WhatsApp profile name on every session
//   pair      → request a WhatsApp pairing code (from the website /api/pair)
//   unpair    → logout a device (mode 'delete' also wipes session + DB row)
// ─────────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const { prisma, ensureTables } = require("./botDb.js");
const config = require("../settings");

// ── Broadcast buttons ────────────────────────────────────────────────────────
// A broadcast used to go out as bare text in a grey bubble, which is the easiest
// thing in a busy group to scroll past. It now carries the bot's photo and two
// quick replies (see the broadcast case below).
//
// The button ids are real commands and they are built with the SESSION's own
// prefix, read from that session's settings.json: a session that has set
// `.setprefix !` would ignore a hard-coded `.menu`, and the button would look
// broken. Anything the admin supplies overrides these.
function sessionPrefix(conn) {
  const number = String((conn && conn.user && conn.user.id) || "")
    .split("@")[0]
    .split(":")[0]
    .replace(/[^0-9]/g, "");
  try {
    const raw = fs.readFileSync(`./database/sessions/${number}/settings.json`, "utf8");
    const settings = JSON.parse(raw);
    // "" is a real prefix (no-prefix mode), so test the type, not the truthiness.
    if (typeof settings.customPrefix === "string") return settings.customPrefix;
  } catch (e) {
    // No settings file yet — the default prefix is what the engine uses too.
  }
  return ".";
}

/** The buttons a broadcast carries when the admin did not choose any. */
function defaultBroadcastButtons(conn) {
  const p = sessionPrefix(conn);
  return [
    { id: `${p}menu`, text: "📜 Menu" },
    { id: `${p}plans`, text: "💳 Plans" },
  ];
}

/**
 * Whatever the admin asked for, in the shape sendButtonMessage expects.
 *
 * Returns the defaults when the admin sent nothing usable, so a broadcast never
 * goes out with no buttons at all. WhatsApp caps a button label at 20 characters;
 * a longer one is not rendered trimmed, it fails to send.
 */
function broadcastButtonsFrom(payload, conn) {
  const list = Array.isArray(payload && payload.buttons) ? payload.buttons : [];
  const cleaned = list
    .map((b) => ({
      id: String((b && (b.id || b.command)) || "").trim(),
      text: String((b && (b.text || b.label)) || "").trim().slice(0, 20),
    }))
    .filter((b) => b.id && b.text)
    .slice(0, 3);
  return cleaned.length ? cleaned : defaultBroadcastButtons(conn);
}

const startedAt = Date.now();
const HEARTBEAT_MS = 30 * 1000;
const CONTROL_POLL_MS = 15 * 1000;

let lastHeartbeatError = null;
let cachedIp = config.botIp || process.env.BOT_IP || null;

// Server public IP — fetched once at startup, cached forever (env BOT_IP overrides).
async function getPublicIp() {
  if (cachedIp) return cachedIp;
  try {
    const res = await fetch("https://api.ipify.org", {
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const ip = (await res.text()).trim();
      if (ip) cachedIp = ip;
    }
  } catch (e) {}
  return cachedIp || "";
}

// Fingerprint of the command registry (row count + newest updated_at). When it
// changes, the registry was edited from the website admin — re-import it so the
// change goes live without restarting the bot. Updated only on a successful
// import, so a transient DB failure retries on the next poll.
let lastRegistryFingerprint = null;

// numbers currently being paired (guards against duplicate sockets)
const pairingInFlight = new Set();

// ── Per-device settings ─────────────────────────────────────────────────────
// The dashboard's Devices → Settings edits the SAME files the in-chat commands
// write, so "🩸autoread off" and the website always agree:
//   settings.json   { customPrefix }      (.setprefix)
//   chatbot.json    { "*": true }         (.chatbot on|off)
//   <name>.json     { enabled }           (autoread, autotyping, autorecording,
//                                          autoreact, autostatus, autolike, alwaysonline)
const DEVICE_TOGGLES = ["chatbot", "autoread", "autotyping", "autorecording", "autoreact", "autostatus", "autolike", "alwaysonline"];

function readDeviceSettings(number) {
  const digits = String(number || "").replace(/\D/g, "");
  if (!digits) return null;
  try {
    const fs = require("fs");
    const dir = `./database/sessions/${digits}`;
    if (!fs.existsSync(dir)) return null;
    const { loadJSON } = require("../helper/function");
    const prefs = loadJSON(`${dir}/settings.json`, {});
    const prefix = typeof prefs.customPrefix === "string" && prefs.customPrefix.trim() ? prefs.customPrefix.trim() : ".";
    const chatbot = loadJSON(`${dir}/chatbot.json`, {});
    const out = { prefix, chatbot: chatbot["*"] === true || Object.keys(chatbot).some((k) => chatbot[k] === true) };
    for (const name of DEVICE_TOGGLES) {
      if (name === "chatbot") continue;
      const t = loadJSON(`${dir}/${name}.json`, { enabled: false });
      out[name] = t && t.enabled === true;
    }
    return out;
  } catch (e) {
    return null;
  }
}

function applyDeviceSettings(number, incoming) {
  const fs = require("fs");
  const { loadJSON, saveJSON } = require("../helper/function");
  const digits = String(number || "").replace(/\D/g, "");
  const dir = `./database/sessions/${digits}`;
  if (!digits || !fs.existsSync(dir)) throw new Error("That number has no session on this bot.");
  const next = incoming && typeof incoming === "object" ? incoming : {};
  const applied = [];
  const truthy = (v) => v === true || v === "true" || v === "on" || v === 1 || v === "1";

  if (Object.prototype.hasOwnProperty.call(next, "prefix")) {
    const p = String(next.prefix == null ? "" : next.prefix).trim();
    if (/\s/.test(p)) throw new Error("Prefix cannot contain spaces.");
    if (Array.from(p).length > 4) throw new Error("Prefix must be 1–4 characters.");
    const prefs = loadJSON(`${dir}/settings.json`, {});
    if (p) prefs.customPrefix = p; else delete prefs.customPrefix;
    saveJSON(`${dir}/settings.json`, prefs);
    applied.push("prefix");
  }

  if (Object.prototype.hasOwnProperty.call(next, "chatbot")) {
    const on = truthy(next.chatbot);
    // Same shape .chatbot on writes: "*" switches it on for every chat.
    saveJSON(`${dir}/chatbot.json`, on ? { "*": true } : {});
    applied.push("chatbot");
  }

  for (const name of DEVICE_TOGGLES) {
    if (name === "chatbot") continue;
    if (!Object.prototype.hasOwnProperty.call(next, name)) continue;
    const on = truthy(next[name]);
    if (name === "autoreact") {
      const cur = loadJSON(`${dir}/autoreact.json`, {});
      saveJSON(`${dir}/autoreact.json`, { ...cur, enabled: on });
    } else {
      saveJSON(`${dir}/${name}.json`, { enabled: on });
    }
    applied.push(name);
  }

  return { applied, settings: readDeviceSettings(digits) };
}

async function reportStatus() {
  try {
    await ensureTables();
    const { getRemoteStatus } = require("./remoteCommands");
    const rs = getRemoteStatus();

    let sessions = 0;
    try {
      const WA = require("../whatsapp");
      sessions = WA.activeSessions ? WA.activeSessions.size : 0;
    } catch {}

    // The numbers the bot currently holds in ./database/sessions/ — the admin
    // uses this list to show which sessions are really active on the bot.
    let sessionNumbers = [];
    try {
      const fs = require("fs");
      sessionNumbers = fs
        .readdirSync("./database/sessions", { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {}

    await prisma.$executeRawUnsafe(
      `ALTER TABLE bot_status ADD COLUMN IF NOT EXISTS session_numbers TEXT DEFAULT '[]'`
    );
    await prisma.$executeRawUnsafe(
      `ALTER TABLE bot_status ADD COLUMN IF NOT EXISTS ip_address TEXT DEFAULT ''`
    );
    await prisma.$executeRawUnsafe(
      `ALTER TABLE bot_status ADD COLUMN IF NOT EXISTS devices_meta TEXT DEFAULT '{}'`
    );

    // Per-session telemetry (online/battery/plugged/lastSeen) from whatsapp.js
    let devicesMeta = {};
    try {
      const WA = require("../whatsapp");
      for (const [num, t] of WA.sessionTelemetry || []) {
        devicesMeta[num] = t;
      }
    } catch {}

    const ip = await getPublicIp();

    // One row PER BOT — not one row called 'main'.
    //
    // bot_status is keyed by bot_id with ON CONFLICT (bot_id), so the single
    // insert that used to live here did not add a second row when a second bot
    // ran: it OVERWROTE the first one, and anything reading this table could
    // only ever see whichever heartbeat landed last.
    //
    // Session folders carry no profile of their own, so paired.json is what maps
    // a folder to its bot. A folder with no entry — a leftover from a pairing
    // that failed part way — belongs to the primary profile, the same rule used
    // everywhere else in this feature.
    const profiles = require("./profiles");
    const { loadJSON } = require("../helper/function");
    let paired = [];
    try {
      paired = loadJSON("./database/paired.json", []);
    } catch {}
    const ownerOf = (n) => {
      const e = (Array.isArray(paired) ? paired : []).find(
        (s) => String(s.number) === String(n)
      );
      return e ? profiles.profileOf(e) : profiles.primary().id;
    };

    const version = require("../package.json").version || "3.0.0";
    const uptime = Math.floor((Date.now() - startedAt) / 1000);

    for (const profile of profiles.list()) {
      const mine = sessionNumbers.filter((n) => ownerOf(n) === profile.id);
      const meta = {};
      for (const n of mine) {
        if (devicesMeta[n]) {
          // The dashboard reads number → settings straight from this column.
          meta[n] = { ...devicesMeta[n], settings: readDeviceSettings(n) };
        }
      }

      await prisma.$executeRawUnsafe(
        `INSERT INTO bot_status (bot_id, online, version, uptime_seconds, telegram_online, whatsapp_sessions, command_count, last_sync_at, last_sync_error, session_numbers, ip_address, devices_meta, last_seen_at)
         VALUES ($1, true, $2, $3, true, $4, $5, $6::timestamp, $7, $8, $9, $10, CURRENT_TIMESTAMP)
         ON CONFLICT (bot_id) DO UPDATE SET
           online = true,
           version = EXCLUDED.version,
           uptime_seconds = EXCLUDED.uptime_seconds,
           telegram_online = true,
           whatsapp_sessions = EXCLUDED.whatsapp_sessions,
           command_count = EXCLUDED.command_count,
           last_sync_at = EXCLUDED.last_sync_at,
           last_sync_error = EXCLUDED.last_sync_error,
           session_numbers = EXCLUDED.session_numbers,
           ip_address = EXCLUDED.ip_address,
           devices_meta = EXCLUDED.devices_meta,
           last_seen_at = CURRENT_TIMESTAMP`,
        profile.id,
        version,
        uptime,
        mine.length,
        rs.count,
        rs.syncedAt,
        rs.lastError,
        JSON.stringify(mine),
        ip,
        JSON.stringify(meta)
      );
    }

    lastHeartbeatError = null;
  } catch (e) {
    const msg = `Heartbeat failed: ${e.message}`;
    if (lastHeartbeatError !== msg) {
      lastHeartbeatError = msg;
      console.log(`⚠ ${msg}`);
    }
  }
}

async function pollControls() {
  try {
    await ensureTables();
    // Only claim requests aimed at a bot this process actually serves.
    //
    // A request naming a bot that is not running here stays pending rather than
    // being picked up and paired by the wrong one. For WhatsApp that is not a
    // mistake you can quietly undo — the code would be issued against the wrong
    // session and the user would have no way to tell from the website.
    //
    // The ids are stripped to [A-Za-z0-9_-] before being interpolated, because
    // they come from a settings field and Prisma's raw binding cannot carry an
    // array into an IN list.
    const profiles = require("./profiles");
    const served = profiles
      .list()
      .map((p) => String(p.id).replace(/[^A-Za-z0-9_-]/g, ""))
      .filter(Boolean);
    const targets = served.length ? served.map((id) => `'${id}'`).join(",") : "''";

    const controls = await prisma.$queryRawUnsafe(`
      UPDATE bot_control SET status = 'claimed', claimed_at = CURRENT_TIMESTAMP
      WHERE id IN (
        SELECT id FROM bot_control
         WHERE status = 'pending'
           AND (bot_id IS NULL OR bot_id = '' OR bot_id IN (${targets}))
         ORDER BY id ASC LIMIT 10
      )
      RETURNING id, action, payload, bot_id
    `);

    for (const control of controls) {
      try {
        // Carry the claimed target into the payload.
        //
        // The website names its bot in the bot_id COLUMN, and the claim above
        // uses it — but executeControl only ever sees the payload, so without
        // this the pairing would look targeted and still be recorded under
        // whatever profile the Telegram user last picked. A payload that names
        // its own bot wins, being the more specific of the two.
        const payload = { ...(control.payload || {}) };
        if (!payload.bot && control.bot_id) payload.bot = control.bot_id;

        const result = await executeControl(control.action, payload);
        await reportControl(control.id, "done", result);
      } catch (e) {
        await reportControl(control.id, "failed", e.message || String(e));
      }
    }

    // Auto-detect admin edits to the command registry (~15s cadence).
    await checkCommandRegistry();
  } catch (e) {}
}

// Compares the live bot_commands table against the last imported state and
// re-imports when the admin changed/added/removed a command from the website.
async function checkCommandRegistry() {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS cnt, MAX(updated_at) AS max_at FROM bot_commands`
    );
    const cnt = rows[0] ? Number(rows[0].cnt) : 0;
    const maxAt = rows[0] && rows[0].max_at ? new Date(rows[0].max_at).toISOString() : "";
    const fp = `${cnt}|${maxAt}`;

    if (lastRegistryFingerprint === null) {
      // First poll — the boot sync (index.js) already imported the registry.
      lastRegistryFingerprint = fp;
      return;
    }

    if (fp !== lastRegistryFingerprint) {
      const { syncRemoteCommands } = require("./remoteCommands");
      const r = await syncRemoteCommands();
      if (r.ok) {
        lastRegistryFingerprint = fp;
        console.log(`↻ Command registry changed — auto re-imported ${r.data.commands.length} commands`);
      } else {
        console.log(`⚠ Command registry auto re-import failed: ${r.error}`);
      }
    }
  } catch (e) {
    // bot_commands missing or DB unavailable — retry on the next poll.
  }
}

async function reportControl(id, status, result) {
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE bot_control SET status = $1, result = $2, done_at = CURRENT_TIMESTAMP WHERE id = $3`,
      status,
      String(result).slice(0, 500),
      id
    );
  } catch (e) {}
}

async function executeControl(action, payload) {
  switch (action) {
    case "sync": {
      const { syncRemoteCommands } = require("./remoteCommands");
      const r = await syncRemoteCommands();
      if (!r.ok) throw new Error(r.error);
      return `Imported ${r.data.commands.length} commands from the shared database`;
    }

    case "broadcast": {
      if (!payload || typeof payload.message !== "string" || !payload.message.trim()) {
        throw new Error("Missing message");
      }
      const WA = require("../whatsapp");
      const { sendButtonMessage } = require("./buttons");
      let sent = 0;
      let sessions = 0;
      for (const [, conn] of WA.activeSessions || []) {
        sessions++;
        try {
          // One call per session, not per group: the prefix — and therefore the
          // buttons' ids — belongs to the session.
          const buttons = broadcastButtonsFrom(payload, conn);
          const image = payload.image ? { url: String(payload.image) } : null;
          const groups = await conn.groupFetchAllParticipating();
          for (const gid of Object.keys(groups || {})) {
            // Carries the bot's photo (see lib/replyImage.js) plus the buttons.
            // sendButtonMessage falls back to plain text on its own if the
            // interactive send is refused, so a broadcast still lands either way.
            await sendButtonMessage(conn, gid, {
              text: payload.message,
              footer: config.signature || `© ${config.botName}`,
              buttons,
              image,
            });
            sent++;
          }
        } catch (e) {}
      }
      if (sessions === 0) throw new Error("No active WhatsApp sessions to broadcast to");
      return `Broadcast sent to ${sent} group(s) across ${sessions} session(s)`;
    }

    case "botname": {
      if (!payload || typeof payload.name !== "string" || !payload.name.trim()) {
        throw new Error("Missing name");
      }
      const WA = require("../whatsapp");
      let done = 0;
      for (const [, conn] of WA.activeSessions || []) {
        try {
          await conn.updateProfileName(payload.name.trim());
          done++;
        } catch (e) {}
      }
      if (done === 0) throw new Error("No active WhatsApp sessions to rename");
      return `Profile name updated on ${done} session(s)`;
    }

    // Pairing requested from the website: number + account id are stored in the
    // control payload; the pairing code is reported back as the result so the
    // website can show it to the user. Same gates as the Telegram /pair flow.
    case "pair": {
      const { number, accountId } = payload || {};
      const digits = String(number || "").replace(/\D/g, "");
      if (!digits || digits.length < 10 || digits.length > 15) {
        throw new Error("Invalid phone number.");
      }

      // Which bot is this pairing for? The website names one when it queues the
      // request. Failing here on an unknown name is deliberate: without it the
      // pairing would succeed into the primary profile and look fine while
      // landing on the wrong bot.
      const profiles = require("./profiles");
      if (payload && payload.bot) {
        if (!profiles.setPendingProfile(digits, payload.bot)) {
          throw new Error(
            'Unknown bot "' + payload.bot + '" — check the bot_profiles setting.'
          );
        }
      }

      const WA = require("../whatsapp");
      if (WA.activeSessions.has(digits)) {
        throw new Error("This number is already paired.");
      }
      if (pairingInFlight.has(digits)) {
        throw new Error("Pairing already in progress for this number — try again in a minute.");
      }

      // Leftovers from a pairing that never opened: the folder holds registered
      // credentials (creds.registered flips as soon as the phone accepts the
      // code) but the number is not a live device here, so requestPairingCode
      // refused it with "This number is already registered." and nothing could
      // clear it — paired.json had no entry, so the website's delete had nothing
      // to own. A folder with no live entry is not serving anyone: clear it and
      // start the pairing from a clean state instead of refusing forever.
      try {
        const fs = require("fs");
        const { loadJSON, saveJSON } = require("../helper/function");
        const paired = loadJSON("./database/paired.json", []);
        const known = paired.find((s) => s.number === digits);
        const stale = !known || known.orphan || known.active === false || !known.userId;
        if (stale) {
          const folder = `./database/sessions/${digits}`;
          try { fs.rmSync(folder, { recursive: true, force: true }); } catch (e) {}
          if (known) {
            saveJSON("./database/paired.json", paired.filter((s) => s.number !== digits));
          }
        }
      } catch (e) {}

      if (accountId) {
        const sub = require("./subscription");
        await sub.getOrCreateUser(accountId);

        // global premium-only toggle (mirrors the Telegram bot's runtime flag)
        let premiumOnly = false;
        try {
          premiumOnly = !!JSON.parse(
            require("fs").readFileSync("./database/settings.json", "utf8")
          ).premiumOnly;
        } catch {}
        if (premiumOnly) {
          const s = await sub.getUserSubscription(accountId);
          const expired = s.endDate && new Date(s.endDate) < new Date() && s.plan !== "FREE";
          if (!s || (expired ? "FREE" : s.plan || "FREE") === "FREE") {
            throw new Error("Pairing is available to premium users only.");
          }
        }

        if (!(await sub.canAddDevice(accountId))) {
          throw new Error("Device limit reached for this account — upgrade your plan.");
        }
      }

      pairingInFlight.add(digits);
      try {
        const code = await WA.requestPairingCode(digits, accountId || null, { notifyTelegram: false });
        if (accountId) {
          const sub = require("./subscription");
          sub.syncSessionToDb(accountId, digits, "ACTIVE").catch((e) =>
          console.error(`[!] Could not record ${digits} in WhatsAppSession: ${e.message}`)
        );
        }
        return JSON.stringify({ number: digits, code });
      } finally {
        pairingInFlight.delete(digits);
      }
    }

    // Unlink a device from the website: disconnect, remove the session folder,
    // and mark the DB session INACTIVE. Ownership is enforced (paired.json).
    case "unpair": {
      const { number, accountId } = payload || {};
      const digits = String(number || "").replace(/\D/g, "");
      if (!digits || digits.length < 10 || digits.length > 15) {
        throw new Error("Invalid phone number");
      }

      const fs = require("fs");
      const { loadJSON, saveJSON } = require("../helper/function");

      const sessions = loadJSON("./database/paired.json", []);
      const entry = sessions.find((s) => s.number === digits);

      // A record that names another account is not ours to remove.
      if (entry && entry.userId != null && accountId && String(entry.userId) !== String(accountId)) {
        throw new Error("This number is not linked to your account");
      }

      // No record, or a record with no owner: the number is not a tracked
      // device — a pairing that never opened, or a folder left behind. Refusing
      // here is what made such a number impossible to repair: the website said
      // "already linked, unpair it first", the bot answered "not linked to your
      // account", and every delete ended in the same error. The database row is
      // the only other ownership record, so it is checked before touching
      // someone else's device.
      if (!entry || entry.userId == null) {
        try {
          const { prisma } = require("./botDb");
          const rows = await prisma.$queryRawUnsafe(
            `SELECT u."telegramId" AS owner
               FROM "WhatsAppSession" s
               JOIN "User" u ON u.id = s."userId"
              WHERE s."phoneNumber" = $1 LIMIT 1`,
            digits
          );
          const holder = rows && rows[0] ? rows[0].owner : null;
          if (holder != null && accountId && String(holder) !== String(accountId)) {
            throw new Error("This number is not linked to your account");
          }
        } catch (e) {
          if (/not linked to your account/.test(e.message || "")) throw e;
        }
      }

      const WA = require("../whatsapp");
      const conn = WA.activeSessions.get(digits);
      if (conn) {
        try { await conn.logout(); } catch (e) {}
        try { conn.end(); } catch (e) {}
        WA.activeSessions.delete(digits);
      }

      // Unlink = logout only: the device is logged out of WhatsApp and the
      // pairing removed; the session folder + DB row are kept.
      saveJSON("./database/paired.json", sessions.filter((s) => s.number !== digits));

      try {
        const { prisma } = require("./botDb");
        await prisma.$executeRawUnsafe(
          `UPDATE "WhatsAppSession" SET status = 'INACTIVE', "updatedAt" = CURRENT_TIMESTAMP WHERE "phoneNumber" = $1`,
          digits
        );
      } catch (e) {}

      // mode "delete" = full wipe: also delete the session folder and the DB row
      if (payload && payload.mode === "delete") {
        try { fs.rmSync(`./database/sessions/${digits}`, { recursive: true, force: true }); } catch (e) {}
        try {
          const { prisma } = require("./botDb");
          await prisma.$executeRawUnsafe(
            `DELETE FROM "WhatsAppSession" WHERE "phoneNumber" = $1`,
            digits
          );
        } catch (e) {}
      }

      return payload && payload.mode === "delete" ? `Deleted ${digits}` : `Unpaired ${digits}`;
    }

    // Dashboard → Devices → click a number → Settings. Writes that session's
    // files (prefix, chatbot, auto-read/typing/recording/react/status/like,
    // always online) so the owner never has to open WhatsApp to flip a switch.
    case "settings": {
      const outcome = applyDeviceSettings(payload && payload.number, payload && payload.settings);
      return JSON.stringify({ number: String((payload && payload.number) || "").replace(/\D/g, ""), ...outcome });
    }

    default:
      throw new Error(`Unknown control action: ${action}`);
  }
}

function start() {
  reportStatus();
  pollControls();
  setInterval(reportStatus, HEARTBEAT_MS);
  setInterval(pollControls, CONTROL_POLL_MS);
}

module.exports = { start, reportStatus, pollControls, executeControl };
