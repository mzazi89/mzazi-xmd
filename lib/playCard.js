// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — .play inline player (AIRich HTML primitive)
//
// The .play command used to deliver the song as a separate audio attachment.
// This module sends the same song *inside* an AIRich HTML card
// (GenAIaeacdsnwHtmlPrimitive, the primitive lib/mzaziPhoneMenu.js already
// uses), so the track plays in place in the chat.
//
// How it works:
//   1. The audio buffer is uploaded to a public file host (helper/uploaders.js
//      — catbox → qu.ax → uguu → pomf2 → …) to get a plain https URL.
//   2. A small self-contained HTML document is built around that URL:
//      artwork-less dark card, title/artist/duration, and a native
//      <audio controls autoplay> element. No <script> — sandboxed HTML
//      primitives commonly strip inline JS, and native controls need none.
//   3. The document is sent through AIRich the same way the phone menu is.
//
// send() returns { ok, mode, url, error? }. A failure here is not fatal: the
// command falls back to the normal audio attachment.
// ─────────────────────────────────────────────────────────────────────────────
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/** Keep the document well inside the primitive's payload budget. */
const MAX_BYTES = 220 * 1024;

const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

function getAIRich() {
  for (const id of ["mzazibaileys"]) {
    try {
      const mod = require(id);
      const B = mod && (mod.AIRich ? mod : mod.MessageBuilders);
      if (B && B.AIRich) return B.AIRich;
    } catch { /* not installed */ }
  }
  return null;
}

// ── upload ────────────────────────────────────────────────────────────────────
async function uploadAudio(audio) {
  const { uploadFile } = require("../helper/uploaders");
  const ext = String(audio.ext || "mp3").replace(/[^a-z0-9]/gi, "") || "mp3";
  const safe = String(audio.title || "track")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "track";
  const file = path.join(os.tmpdir(), `mzazi-play-${Date.now()}-${safe}.${ext}`);
  fs.writeFileSync(file, audio.buffer);
  try {
    const res = await uploadFile(file);
    if (!res || !res.url) throw new Error("uploader returned no URL");
    return { url: String(res.url), service: res.service || "" };
  } finally {
    try { fs.unlinkSync(file); } catch { /* temp file */ }
  }
}

// ── HTML ──────────────────────────────────────────────────────────────────────
function buildHtml({ title, artist, duration, audioUrl, pageUrl, botName }) {
  const t = esc(title || "Unknown title");
  const a = esc(artist || "");
  const d = esc(duration || "");
  const u = esc(audioUrl);
  const p = pageUrl ? esc(pageUrl) : "";
  const bot = esc(botName || "MZAZI XMD");

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t} — ${bot}</title>
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;background:#e8eef6}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#0d1b2a;padding:14px 10px;display:flex;justify-content:center}
.card{width:100%;max-width:340px;border-radius:22px;overflow:hidden;background:linear-gradient(165deg,#0e1c34 0%,#0a1424 58%,#07101d 100%);box-shadow:0 14px 30px rgba(8,22,44,.28)}
.top{padding:18px 18px 14px;background:radial-gradient(120% 90% at 100% 0%,rgba(59,130,246,.55),transparent 60%),radial-gradient(90% 70% at 0% 100%,rgba(2,132,199,.35),transparent 62%)}
.eyebrow{font-size:10px;letter-spacing:.16em;color:#93c5fd;font-weight:700;margin-bottom:8px}
.title{font-size:18px;line-height:1.25;font-weight:700;color:#f8fbff;margin:0 0 6px;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.who{font-size:12.5px;color:#c7d9f2;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pill{font-size:11px;color:#0b1a2e;font-weight:700;background:#bfdbfe;border-radius:999px;padding:2px 9px}
.body{padding:14px 16px 16px}
audio{width:100%;height:44px;border-radius:12px;background:#0b1a2e;outline:none;display:block}
.row{display:flex;gap:8px;margin-top:12px}
.link{flex:1;text-align:center;text-decoration:none;font-size:12.5px;font-weight:700;border-radius:11px;padding:10px 8px}
.primary{background:#2563eb;color:#eff6ff}
.ghost{background:rgba(147,197,253,.14);color:#93c5fd;border:1px solid rgba(147,197,253,.28)}
.foot{margin-top:11px;font-size:10.5px;color:#8fa9c9;text-align:center}
</style></head>
<body>
<div class="card">
  <div class="top">
    <div class="eyebrow">NOW PLAYING · ${bot}</div>
    <div class="title">${t}</div>
    <div class="who">${a ? `<span>${a}</span>` : ""}${d ? `<span class="pill">${d}</span>` : ""}</div>
  </div>
  <div class="body">
    <audio controls autoplay preload="auto" playsinline src="${u}">Your device can't play this audio. <a href="${u}">Download</a></audio>
    <div class="row">
      <a class="link primary" href="${u}" target="_blank" rel="noopener">▶ Open player</a>
      ${p ? `<a class="link ghost" href="${p}" target="_blank" rel="noopener">SoundCloud</a>` : ""}
    </div>
    <div class="foot">Tap play if the track does not start on its own.</div>
  </div>
</div>
</body></html>`;
}

// ── send ──────────────────────────────────────────────────────────────────────
/**
 * audio: { buffer, title, artist, duration, mime, ext, url }
 * ctx:   { client, jid, botName }
 */
async function send(ctx = {}) {
  const client = ctx.client;
  const jid = ctx.jid;
  const audio = ctx.audio;

  if (!client || !jid) return { ok: false, error: "missing client or jid" };
  if (!audio || !audio.buffer || !audio.buffer.length) return { ok: false, error: "no audio buffer" };

  const AIRich = getAIRich();
  if (!AIRich) return { ok: false, error: "AIRich unavailable" };

  let up;
  try {
    up = await uploadAudio(audio);
  } catch (e) {
    return { ok: false, error: `upload: ${e.message}` };
  }

  let host = "";
  try { host = new URL(up.url).host; } catch { /* keep empty */ }

  const html = buildHtml({
    title: audio.title,
    artist: audio.artist,
    duration: typeof audio.duration === "string" ? audio.duration : "",
    audioUrl: up.url,
    pageUrl: audio.url || audio.pageUrl || "",
    botName: ctx.botName || "MZAZI XMD",
  });

  if (Buffer.byteLength(html, "utf8") > MAX_BYTES) {
    return { ok: false, error: "payload too large", url: up.url };
  }

  const trusted = ["mzazi.shop", ...(host ? [host] : [])];

  try {
    const rich = new AIRich(client, { dynamic: true, unsupportedTypeAlert: false });
    rich.addSection({
      view_model: {
        primitive: {
          __typename: "GenAIaeacdsnwHtmlPrimitive",
          payload: html,
          trusted_sources: trusted,
        },
        __typename: "GenAISingleLayoutViewModel",
      },
    });
    await rich.send(jid, { includesUnifiedResponse: true });
    return { ok: true, mode: "html", url: up.url, service: up.service, bytes: Buffer.byteLength(html, "utf8") };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), url: up.url };
  }
}

module.exports = { send, buildHtml, uploadAudio, MAX_BYTES };
