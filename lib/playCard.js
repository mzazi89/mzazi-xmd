// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — .play inline player (AIRich HTML mini-app)
//
// Sends the track inside an AIRich HTML card (GenAIaeacdsnwHtmlPrimitive) so
// it plays in place in the chat.
//
// What the WhatsApp Android WebView actually allows (measured, see the
// @rabbitxmd/baileys notes on HTML mini apps):
//   • The page renders in an opaque-origin WebView: <script> runs, taps work,
//     <audio> plays — but ONLY from data: URIs. Every remote subresource
//     (https images, audio src, fonts, iframes, fetch/XHR) fails silently.
//   • The whole page is sent inside one message; the receiving client drops
//     anything past ~1 MB, so keep the document under ~960 KB.
//
// Therefore the audio is transcoded to a small mono MP3 with ffmpeg so its
// base64 data URI fits the budget. If it cannot be made to fit, send() returns
// { ok:false } and the .play command falls back to a normal audio attachment.
// ─────────────────────────────────────────────────────────────────────────────
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/** Budget for the final HTML document (wire bytes, under the ~1 MB drop). */
const MAX_HTML = 900 * 1024;
/** Bytes the base64 payload may take, leaving room for the markup. */
const MAX_B64 = 860 * 1024;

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

function durationSeconds(audio) {
  if (Number.isFinite(audio.durationMs) && audio.durationMs > 0) return audio.durationMs / 1000;
  const s = String(audio.duration || "").trim();
  let m = s.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
  if (m) {
    const parts = s.split(":").map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  }
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) return n;
  return 0;
}

// ── transcode to a small mono mp3 ───────────────────────────────────────────
function transcodeToMp3(buffer, ext, kbps) {
  return new Promise((resolve, reject) => {
    let ffmpeg;
    try {
      ffmpeg = require("fluent-ffmpeg");
    } catch (e) {
      return reject(new Error(`fluent-ffmpeg unavailable: ${e.message}`));
    }
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const inFile = path.join(os.tmpdir(), `mzazi-play-${tag}.${String(ext || "m4a").replace(/[^a-z0-9]/gi, "") || "m4a"}`);
    const outFile = path.join(os.tmpdir(), `mzazi-play-${tag}.mp3`);
    fs.writeFileSync(inFile, buffer);
    const cleanup = () => {
      try { fs.unlinkSync(inFile); } catch { /* temp */ }
      try { fs.unlinkSync(outFile); } catch { /* temp */ }
    };
    ffmpeg(inFile)
      .noVideo()
      .audioChannels(1)
      .audioFrequency(22050)
      .audioBitrate(kbps)
      .toFormat("mp3")
      .on("error", (err) => { cleanup(); reject(new Error(`ffmpeg: ${err.message}`)); })
      .on("end", () => {
        try {
          const out = fs.readFileSync(outFile);
          cleanup();
          resolve(out);
        } catch (e) { cleanup(); reject(e); }
      })
      .save(outFile);
  });
}

/** Return { dataUri, kbps, bytes } or throw when the audio cannot fit. */
async function encodeForWebView(audio) {
  const secs = durationSeconds(audio);
  if (!secs || secs > 600) throw new Error("duration unknown or too long for an inline card");

  // Largest bitrate (kbps) whose base64 fits MAX_B64.
  const maxBytes = Math.floor((MAX_B64 * 3) / 4);
  const want = Math.floor((maxBytes * 8) / secs / 1000);
  const ladder = [32, 24, 16].filter((k) => k <= want + 1); // +1: rounding slack
  const kbps = ladder.length ? ladder[0] : 0;
  if (!kbps) throw new Error(`track too long for inline audio (${Math.round(secs)}s)`);

  const mp3 = await transcodeToMp3(audio.buffer, audio.ext || audio.mime, kbps);
  const b64 = mp3.toString("base64");
  if (b64.length > MAX_B64) throw new Error(`inline audio too large (${Math.round(b64.length / 1024)} KB)`);
  return { dataUri: `data:audio/mpeg;base64,${b64}`, kbps, bytes: mp3.length };
}

// ── HTML (self-contained, fixed height, no remote resources) ────────────────
const CARD_HEIGHT = 320;

function buildHtml({ title, artist, duration, dataUri, botName }) {
  const t = esc(title || "Unknown title");
  const a = esc(artist || "");
  const d = esc(duration || "");
  const bot = esc(botName || "MZAZI XMD");
  const H = CARD_HEIGHT;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title>
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;height:${H}px;max-height:${H}px;overflow:hidden;background:#e8eef6}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#0d1b2a;display:flex;justify-content:center;align-items:flex-start;padding:12px 10px}
.card{width:100%;max-width:340px;height:${H - 24}px;border-radius:22px;overflow:hidden;background:linear-gradient(165deg,#0e1c34 0%,#0a1424 58%,#07101d 100%);box-shadow:0 14px 30px rgba(8,22,44,.28);display:flex;flex-direction:column}
.art{flex:1;position:relative;background:radial-gradient(120% 100% at 100% 0%,rgba(59,130,246,.65),transparent 60%),radial-gradient(90% 80% at 0% 100%,rgba(2,132,199,.45),transparent 62%),#0b1830;display:flex;flex-direction:column;justify-content:flex-end;padding:14px 16px}
.eyebrow{font-size:9.5px;letter-spacing:.16em;color:#93c5fd;font-weight:700;margin-bottom:6px}
.title{font-size:17px;line-height:1.22;font-weight:700;color:#f8fbff;margin:0 0 5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.who{font-size:12px;color:#c7d9f2;display:flex;gap:8px;align-items:center}
.pill{font-size:10.5px;color:#0b1a2e;font-weight:700;background:#bfdbfe;border-radius:999px;padding:1px 8px}
.controls{padding:10px 16px 14px;display:flex;align-items:center;gap:12px}
.plt{width:46px;height:46px;border-radius:50%;border:0;background:#2563eb;color:#eff6ff;font-size:17px;display:flex;align-items:center;justify-content:center;flex:0 0 auto}
.plt:active{transform:scale(.96)}
.mid{flex:1;min-width:0}
.bar{position:relative;height:6px;border-radius:999px;background:rgba(147,197,253,.22);overflow:hidden}
.fill{position:absolute;left:0;top:0;bottom:0;width:0%;background:linear-gradient(90deg,#3b82f6,#93c5fd);border-radius:999px}
.times{display:flex;justify-content:space-between;font-size:10.5px;color:#8fa9c9;margin-top:5px}
.foot{font-size:9.5px;color:#7f97b6;text-align:center;padding:0 0 8px}
</style></head>
<body>
<div class="card">
  <div class="art">
    <div class="eyebrow">NOW PLAYING · ${bot}</div>
    <div class="title">${t}</div>
    <div class="who">${a ? `<span>${a}</span>` : ""}${d ? `<span class="pill">${d}</span>` : ""}</div>
  </div>
  <div class="controls">
    <button class="plt" id="b" aria-label="Play">&#9654;</button>
    <div class="mid">
      <div class="bar" id="bar"><div class="fill" id="f"></div></div>
      <div class="times"><span id="cur">0:00</span><span id="dur">${d || "0:00"}</span></div>
    </div>
  </div>
  <div class="foot">Tap play to listen · MZAZI TECH</div>
</div>
<audio id="au" preload="auto" src="${dataUri}"></audio>
<script>
(function(){
  var au=document.getElementById('au'),b=document.getElementById('b'),f=document.getElementById('f'),c=document.getElementById('cur'),du=document.getElementById('dur'),bar=document.getElementById('bar');
  function fmt(s){s=Math.floor(s||0);return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2)}
  function paint(){var d=au.duration||0;if(d>0){f.style.width=((au.currentTime/d)*100)+'%';du.textContent=fmt(d)}c.textContent=fmt(au.currentTime)}
  function toggle(){if(au.paused){au.play().catch(function(){})}else{au.pause()}}
  b.addEventListener('click',toggle);
  au.addEventListener('play',function(){b.innerHTML='&#10074;&#10074;'});
  au.addEventListener('pause',function(){b.innerHTML='&#9654;'});
  au.addEventListener('ended',function(){b.innerHTML='&#9654;';f.style.width='0%';c.textContent='0:00'});
  au.addEventListener('timeupdate',paint);
  au.addEventListener('loadedmetadata',paint);
  bar.addEventListener('click',function(e){var r=bar.getBoundingClientRect();var d=au.duration||0;if(d>0&&r.width>0){au.currentTime=((e.clientX-r.left)/r.width)*d;paint()}});
})();
</script>
</body></html>`;
}

// ── send ──────────────────────────────────────────────────────────────────────
/**
 * audio: { buffer, title, artist, duration, durationMs, mime, ext, url }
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

  let enc;
  try {
    enc = await encodeForWebView(audio);
  } catch (e) {
    return { ok: false, error: `encode: ${e.message}` };
  }

  const html = buildHtml({
    title: audio.title,
    artist: audio.artist,
    duration: typeof audio.duration === "string" ? audio.duration : "",
    dataUri: enc.dataUri,
    botName: ctx.botName || "MZAZI XMD",
  });

  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_HTML) return { ok: false, error: `payload too large (${Math.round(bytes / 1024)} KB)` };

  const label = `🎵 ${audio.title || "Audio"}${audio.artist ? " — " + audio.artist : ""}${audio.duration ? " · " + audio.duration : ""}`;

  try {
    const rich = new AIRich(client, { unsupportedTypeAlert: false });
    const section = {
      view_model: {
        primitive: {
          __typename: "GenAIaeacdsnwHtmlPrimitive",
          payload: html,
          trusted_sources: ["mzazi.shop"],
        },
        __typename: "GenAISingleLayoutViewModel",
      },
    };
    // Plain-text submessage alongside the section: the only part Web/Desktop
    // clients can show, and it keeps the section↔submessage pairing the
    // client expects (messageType 2 = text).
    rich._addContent(section, { messageType: 2, messageText: label }, {});
    // One relay only (bypassDownload:false): the follow-up edit redraws the
    // WebView and, on a rich card, has been seen to leave it blank.
    await rich.send(jid, { includesUnifiedResponse: true, bypassDownload: false });
    return { ok: true, mode: "html", bytes, kbps: enc.kbps, audioBytes: enc.bytes };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

module.exports = { send, buildHtml, encodeForWebView, MAX_HTML, CARD_HEIGHT };
