'use strict'
// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — .play3: the vinyl-deck music card with synced lyrics
//
// Ported from "The Cursed Lords" bot (play3.js, MIT). Same HTML card: a spinning
// vinyl deck, cover-derived colours, a full player (play/pause, ±10s, seek, loop,
// mute) and live lyrics, all inside an AIRich HTML primitive. The audio is
// embedded in the page as a data: URI — the card's WebView is offline, so it can
// only play what is inside the message.
//
// The audio source is this bot's own SoundCloud resolver (lib/soundcloud.js), the
// source that works from this host; a YouTube link still goes to lib/ytAudio.js.
// ─────────────────────────────────────────────────────────────────────────────

const axios = require('axios')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { AIRich } = require('../settings/MessageBuilderNew.js')
const sc = require('./soundcloud')
let sharp = null
try { sharp = require('sharp') } catch {}
let ytAudio = null
try { ytAudio = require('./ytAudio') } catch {}

const cfg = () => Object.assign({ clipSec: 0, kbps: 0, maxKB: 640, fallbackAudio: false }, global.play3 || {})

// ---------------------------------------------------------------- util
const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const toSec = (d) => String(d || '').split(':').reverse().reduce((a, v, i) => a + (parseInt(v, 10) || 0) * 60 ** i, 0)
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// "Artist - Title (Official Video) | Lyrics" -> { artist, track }
function splitTitle(title, channel) {
  let t = String(title || '')
    .replace(/[\[(【][^\])】]*(official|video|lyrics?|lirik|audio|mv|clip|visualizer|hd|4k|remaster|live|sound|fyp|tiktok|viral)[^\])】]*[\])】]/gi, ' ')
    .replace(/\b(official\s*(music\s*)?(video|audio)|lyric\s*video|video\s*clip|lirik|lyrics?)\b/gi, ' ')
    .replace(/\s*[|｜•]\s*.*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  let artist = String(channel || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*official\s*$/i, '').trim()
  const m = t.match(/^(.{2,60}?)\s+[-–—]\s+(.{2,100})$/)
  if (m) { artist = m[1].trim(); t = m[2].trim() }
  return { artist, track: t.replace(/\s+(ft|feat)\.?\s.*$/i, '').trim() }
}

function sniffMime(b) {
  const h = b.slice(0, 12)
  if (h.slice(4, 8).toString('latin1') === 'ftyp') return 'audio/mp4'
  if (h.slice(0, 4).toString('latin1') === 'OggS') return 'audio/ogg'
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return 'audio/webm'
  if (h.slice(0, 4).toString('latin1') === 'RIFF') return 'audio/wav'
  return 'audio/mpeg'
}

// ---------------------------------------------------------------- ffmpeg on buffers
function ffmpegRun(buffer, outExt, buildArgs, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const id = `play3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const input = path.join(os.tmpdir(), `${id}.in`)
    const output = path.join(os.tmpdir(), `${id}.${outExt}`)
    const done = (fn, v) => { for (const f of [input, output]) { try { fs.rmSync(f, { force: true }) } catch {} } fn(v) }
    try { fs.writeFileSync(input, buffer) } catch (e) { return reject(e) }
    let stderr = ''
    let p
    try { p = spawn('ffmpeg', ['-y', ...buildArgs(input, output)], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (e) {
      try { fs.rmSync(input, { force: true }) } catch {}
      return reject(e.code === 'ENOENT' ? new Error('ffmpeg not installed') : e)
    }
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch {} ; done(reject, new Error('ffmpeg timeout')) }, timeoutMs)
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-600) })
    p.on('error', (e) => { clearTimeout(timer); done(reject, e.code === 'ENOENT' ? new Error('ffmpeg not installed') : e) })
    p.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return done(reject, new Error(`ffmpeg ${code}: ${stderr.trim().split('\n').slice(-2).join(' | ')}`))
      try { const out = fs.readFileSync(output); done(resolve, out) } catch (e) { done(reject, e) }
    })
  })
}

// Compress the audio so the whole card stays under the message ceiling.
// returns { data: Buffer, sec, mime, kbps }
async function makeClip(buf, lenSec, { sec = 0, kbps = 0, maxKB = 640 } = {}) {
  const total = Number(lenSec) || 0
  const len = sec > 0 ? Math.min(sec, total || sec) : total
  const fits = buf.length <= maxKB * 1024
  if (!(kbps > 0) && !(sec > 0) && fits) return { data: buf, sec: len, mime: sniffMime(buf) }
  let k = kbps > 0 ? kbps : Math.floor((maxKB * 1024 * 8) / 1000 / Math.max(10, len || 240) * 0.94)
  k = Math.max(12, Math.min(k, 160))
  // Never let the encoded clip blow past the card budget: the WebView drops any
  // message over ~1 MB, and base64 adds a third on top. Beyond what fits, the
  // card plays the first part of the song (the footer shows "Clip x of y").
  let effSec = sec
  const span = effSec > 0 ? effSec : len
  if (span > 0 && (k * 1000 / 8) * span > maxKB * 1024) {
    effSec = Math.max(20, Math.floor((maxKB * 1024) / (k * 1000 / 8)) - 2)
  }
  const trims = effSec > 0 ? ['-t', String(effSec)] : []
  try {
    const out = await ffmpegRun(buf, 'ogg', (i, o) => ['-i', i, ...trims, '-vn', '-map_metadata', '-1', '-ac', k >= 96 ? '2' : '1', '-c:a', 'libopus', '-b:a', `${k}k`, '-vbr', 'constrained', '-application', 'audio', o], 300000)
    if (out && out.length) return { data: out, sec: effSec > 0 ? effSec : len, mime: 'audio/ogg', kbps: k }
  } catch (e) { console.log('[PLAY3] opus failed, trying mp3:', e.message) }
  try {
    const out = await ffmpegRun(buf, 'mp3', (i, o) => ['-i', i, ...trims, '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', k <= 32 ? '22050' : '44100', '-c:a', 'libmp3lame', '-b:a', `${k}k`, o], 300000)
    if (out && out.length) return { data: out, sec: effSec > 0 ? effSec : len, mime: 'audio/mpeg', kbps: k }
  } catch (e) { console.log('[PLAY3] ffmpeg failed:', e.message) }
  return { data: buf, sec: effSec > 0 ? effSec : len, mime: sniffMime(buf) }
}

// ---------------------------------------------------------------- artwork
async function itunesArtwork(title, artist) {
  try {
    const r = await axios.get('https://itunes.apple.com/search', { params: { term: `${artist || ''} ${title || ''}`.trim(), limit: 1, entity: 'song' }, timeout: 15000 })
    const hit = r.data && r.data.results && r.data.results[0]
    if (hit && hit.artworkUrl100) return String(hit.artworkUrl100).replace('100x100bb', '600x600bb').replace('100x100', '600x600')
  } catch {}
  return ''
}

async function getCover(url) {
  if (!url) return ''
  let buf = null
  try { buf = Buffer.from((await axios.get(url, { responseType: 'arraybuffer', timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0' } })).data) } catch {}
  if (!buf || !buf.length) return ''
  try {
    if (sharp) {
      const out = await sharp(buf).resize(360, 360, { fit: 'cover' }).jpeg({ quality: 62 }).toBuffer()
      return `data:image/jpeg;base64,${out.toString('base64')}`
    }
  } catch {}
  return buf.length < 60000 ? `data:image/jpeg;base64,${buf.toString('base64')}` : ''
}

// ---------------------------------------------------------------- lyrics (LRCLIB)
function parseLrc(lrc) {
  const out = []
  for (const raw of String(lrc || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    if (!stamps.length) continue
    const text = raw.replace(/\[[^\]]*\]/g, '').trim()
    for (const s of stamps) {
      const frac = s[3] ? Number('0.' + s[3]) : 0
      out.push({ t: Number(s[1]) * 60 + Number(s[2]) + frac, s: text })
    }
  }
  out.sort((a, b) => a.t - b.t)
  return out
}

async function getLyrics({ title, artist, durationSec }) {
  const track = String(title || '').trim()
  const who = String(artist || '').trim()
  const dur = Number(durationSec) || 0
  const H = { headers: { 'User-Agent': 'mzazi-xmd-play3/1.0' }, timeout: 15000 }
  const pick = (list) => {
    if (!Array.isArray(list) || !list.length) return null
    const withSync = list.filter((x) => x.syncedLyrics)
    const pool = withSync.length ? withSync : list.filter((x) => x.plainLyrics)
    if (!pool.length) return null
    if (dur) pool.sort((a, b) => Math.abs((a.duration || 0) - dur) - Math.abs((b.duration || 0) - dur))
    const best = pool[0]
    if (dur && best.duration && Math.abs(best.duration - dur) > 25) return null
    return best
  }
  const attempts = [
    () => axios.get('https://lrclib.net/api/get', { ...H, params: { track_name: track, artist_name: who, duration: dur || undefined } }).then((r) => [r.data]),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { track_name: track, artist_name: who } }).then((r) => r.data),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { q: `${who} ${track}`.trim() } }).then((r) => r.data),
    () => axios.get('https://lrclib.net/api/search', { ...H, params: { q: track.slice(0, 80) } }).then((r) => r.data)
  ]
  for (const a of attempts) {
    try {
      const hit = pick(await a())
      if (hit) {
        const synced = hit.syncedLyrics ? parseLrc(hit.syncedLyrics) : []
        if (synced.length >= 3) return { mode: 'sync', lines: synced, title: hit.trackName, artist: hit.artistName }
        if (hit.plainLyrics) return { mode: 'plain', lines: String(hit.plainLyrics).split(/\r?\n/).map((s) => ({ s: s.trim() })), title: hit.trackName, artist: hit.artistName }
      }
    } catch {}
  }
  return { mode: 'none', lines: [] }
}

// ---------------------------------------------------------------- audio source
// SoundCloud first (works from this host), YouTube links via ytAudio when possible.
async function resolveSong(query) {
  if (/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(query) && ytAudio) {
    try {
      const a = await ytAudio.resolveAudio(query)
      const secs = toSec(a.duration)
      return {
        buffer: a.buffer, title: a.title || 'YouTube audio', artist: a.channel || 'YouTube', durationSec: secs,
        artwork: a.videoId ? `https://i.ytimg.com/vi/${a.videoId}/hqdefault.jpg` : '', url: a.sourceUrl || query
      }
    } catch (e) { console.log('[PLAY3] youtube failed, trying SoundCloud:', e.message) }
  }
  const a = await sc.play(query)
  return {
    buffer: a.buffer, title: a.title || 'SoundCloud track', artist: a.artist || '', durationSec: Math.round((a.durationMs || 0) / 1000) || toSec(a.duration),
    artwork: a.artwork || '', url: a.url || '', mime: a.mime || 'audio/mpeg', ext: a.ext || 'mp3'
  }
}
// ---------------------------------------------------------------- card UI
function buildHtml(o) {
  const lyr = { mode: o.lyrics.mode, lines: o.lyrics.lines.slice(0, 400) }
  const state = jsonForScript({ lyr, full: o.fullSec || 0, clip: o.clipSec || 0, hasAudio: !!o.audio })
  const modeBadge = { sync: 'SYNCED', plain: 'TEXT', none: 'EMPTY' }[lyr.mode]
  const note = o.clipSec && o.fullSec && o.clipSec < o.fullSec - 3
    ? `Clip ${mmss(o.clipSec)} of ${mmss(o.fullSec)}${o.fullAudioSent ? ' • full song sent below' : ''}`
    : ''
  return `<style>
:root{--a:#8b5cf6;--b:#22d3ee;--ink:#fff;--mut:#b4b0c4;--sys:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif}
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{background:transparent;color:var(--ink);font-family:var(--sys)}
.wrap{padding:10px;display:flex;justify-content:center}
.pl{position:relative;width:100%;max-width:346px;border-radius:28px;overflow:hidden;background:#0b0912;box-shadow:0 24px 54px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,.1)}
.bg{position:absolute;top:-25%;left:-25%;width:150%;height:150%;object-fit:cover;filter:blur(34px) saturate(1.7);opacity:.62}
.veil{position:absolute;top:0;left:0;right:0;bottom:0;background:linear-gradient(180deg,rgba(8,6,14,.42),rgba(8,6,14,.78) 42%,rgba(6,4,10,.96))}
.glow{position:absolute;width:260px;height:260px;border-radius:50%;left:50%;top:40px;margin-left:-130px;background:var(--a);filter:blur(60px);opacity:.34}
.in{position:relative;padding:18px 18px 16px}
.top{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.np{display:flex;align-items:center;font-size:10px;font-weight:800;letter-spacing:.2em;color:#e9e4ff}
.eq{display:flex;align-items:flex-end;height:14px;margin-right:9px}
.eq i{display:block;width:3px;margin-right:2px;border-radius:2px;background:var(--b);height:4px}
.pl.on .eq i{animation:eq .9s ease-in-out infinite alternate}
.eq i:nth-child(2){animation-delay:-.3s}.eq i:nth-child(3){animation-delay:-.6s}.eq i:nth-child(4){animation-delay:-.15s}
@keyframes eq{from{height:3px}to{height:14px}}
.brand{font-size:10px;font-weight:700;color:var(--mut);letter-spacing:.06em;padding:4px 10px;border-radius:99px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.14)}
.deck{position:relative;height:216px;display:flex;align-items:center;justify-content:center;margin-bottom:12px}
.disc{position:relative;width:204px;height:204px;border-radius:50%;background:repeating-radial-gradient(circle at 50% 50%,#17141f 0,#17141f 2px,#0c0a12 3px,#0c0a12 5px);box-shadow:0 14px 34px rgba(0,0,0,.65),0 0 0 3px rgba(255,255,255,.06),0 0 36px rgba(139,92,246,.28);animation:spin 7s linear infinite;animation-play-state:paused}
.pl.on .disc{animation-play-state:running}
.disc::before{content:'';position:absolute;top:0;left:0;right:0;bottom:0;border-radius:50%;background:conic-gradient(from 30deg,rgba(255,255,255,0),rgba(255,255,255,.13) 12%,rgba(255,255,255,0) 26%,rgba(255,255,255,0) 50%,rgba(255,255,255,.11) 62%,rgba(255,255,255,0) 76%)}
.lab{position:absolute;top:50%;left:50%;width:92px;height:92px;margin:-46px 0 0 -46px;border-radius:50%;overflow:hidden;border:3px solid #0c0a12;box-shadow:0 0 0 2px rgba(255,255,255,.12)}
.lab img{width:100%;height:100%;object-fit:cover;display:block}
.hole{position:absolute;top:50%;left:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#0b0912;box-shadow:inset 0 0 0 2px rgba(255,255,255,.25)}
@keyframes spin{to{transform:rotate(360deg)}}
.arm{position:absolute;right:14px;top:-4px;width:6px;height:112px;border-radius:4px;background:linear-gradient(90deg,#9a96aa,#e6e3f0 50%,#8a869a);transform-origin:50% 8px;transform:rotate(-34deg);transition:transform .7s cubic-bezier(.3,.9,.3,1);box-shadow:0 4px 10px rgba(0,0,0,.5)}
.arm::before{content:'';position:absolute;top:-6px;left:-7px;width:20px;height:20px;border-radius:50%;background:#2a2636;border:2px solid #8a869a}
.arm::after{content:'';position:absolute;bottom:-9px;left:-4px;width:14px;height:16px;border-radius:3px;background:#d8d4e6;transform:rotate(8deg)}
.pl.on .arm{transform:rotate(-8deg)}
.meta{text-align:center;margin:2px 4px 12px}
.ti{font-size:19px;font-weight:800;line-height:1.25;max-height:49px;overflow:hidden;word-break:break-word;text-shadow:0 2px 12px rgba(0,0,0,.6)}
.ar{margin-top:3px;font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar{position:relative;height:26px;display:flex;align-items:center;cursor:pointer;touch-action:none}
.trk{position:relative;width:100%;height:5px;border-radius:5px;background:rgba(255,255,255,.18)}
.fil{position:absolute;left:0;top:0;height:100%;width:0;border-radius:5px;background:linear-gradient(90deg,var(--a),var(--b))}
.kn{position:absolute;top:50%;left:0;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:#fff;box-shadow:0 0 0 4px rgba(255,255,255,.18),0 2px 8px rgba(0,0,0,.5)}
.tm{display:flex;justify-content:space-between;font-size:10.5px;color:var(--mut);font-variant-numeric:tabular-nums;margin-top:1px}
.ct{display:flex;align-items:center;justify-content:center;margin:8px 0 14px}
.bt{width:42px;height:42px;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;margin:0 6px;padding:0}
.bt svg{width:22px;height:22px;fill:currentColor}
.bt:active{transform:scale(.92)}
.bt.sm{width:36px;height:36px;background:transparent;color:var(--mut)}
.bt.sm svg{width:19px;height:19px}
.bt.act{color:var(--b)}
.pp{width:62px;height:62px;margin:0 8px;background:linear-gradient(135deg,var(--a),var(--b));box-shadow:0 10px 26px rgba(0,0,0,.5),0 0 22px var(--a)}
.pp svg{width:28px;height:28px}
.pp .i2{display:none}.pl.on .pp .i1{display:none}.pl.on .pp .i2{display:block}
.tap{position:absolute;left:50%;top:-30px;margin-left:-70px;width:140px;text-align:center;font-size:10.5px;font-weight:700;padding:5px 0;border-radius:99px;background:rgba(0,0,0,.65);border:1px solid rgba(255,255,255,.2);display:none}
.pp-w{position:relative}
.need .tap{display:block}.need .pp{animation:pls 1.4s ease-in-out infinite}
@keyframes pls{50%{transform:scale(1.09)}}
.ly{border-radius:20px;background:rgba(0,0,0,.38);border:1px solid rgba(255,255,255,.1);padding:12px 12px 6px}
.lh{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.lh b{font-size:10px;letter-spacing:.2em}
.lh span{font-size:9px;font-weight:800;letter-spacing:.1em;padding:3px 9px;border-radius:99px;background:rgba(255,255,255,.12);color:var(--b)}
.lw{position:relative;height:178px;overflow:hidden}
.lw::before,.lw::after{content:'';position:absolute;left:0;right:0;height:46px;z-index:2;pointer-events:none}
.lw::before{top:0;background:linear-gradient(180deg,#0a0810,rgba(10,8,16,0))}
.lw::after{bottom:0;background:linear-gradient(0deg,#0a0810,rgba(10,8,16,0))}
.lt{position:absolute;left:0;right:0;top:0;transition:transform .45s cubic-bezier(.3,.8,.3,1)}
.ln{padding:6px 4px;font-size:15px;font-weight:700;line-height:1.35;text-align:center;color:rgba(255,255,255,.34);transition:color .3s,transform .3s,text-shadow .3s;transform:scale(.94);cursor:pointer;word-break:break-word}
.ln.pst{color:rgba(255,255,255,.5)}
.ln.on{color:#fff;transform:scale(1.04);text-shadow:0 0 16px var(--a),0 0 3px rgba(255,255,255,.5)}
.ln.gap{color:var(--b)}
.empty{height:178px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:12px;color:var(--mut);line-height:1.6;padding:0 14px}
.nt{margin-top:8px;text-align:center;font-size:10px;color:var(--mut);letter-spacing:.04em}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<div class="wrap"><div class="pl" id="pl">
${o.cover ? `<img class="bg" src="${o.cover}" alt="">` : ''}<div class="veil"></div><div class="glow"></div>
<div class="in">
 <div class="top"><div class="np"><span class="eq"><i></i><i></i><i></i><i></i></span>NOW PLAYING</div><div class="brand">${esc(o.brand || global.botname || 'MZAZI XMD')} Play</div></div>
 <div class="deck"><div class="disc"><div class="lab">${o.cover ? `<img src="${o.cover}" alt="">` : ''}</div><div class="hole"></div></div><div class="arm"></div></div>
 <div class="meta"><div class="ti">${esc(o.title)}</div><div class="ar">${esc(o.artist)}</div></div>
 <div class="bar" id="bar"><div class="trk"><div class="fil" id="fil"></div><div class="kn" id="kn"></div></div></div>
 <div class="tm"><span id="cur">0:00</span><span id="dur">${mmss(o.clipSec || o.fullSec || 0)}</span></div>
 <div class="ct" id="ct">
  <button class="bt sm" id="lp" aria-label="Repeat"><svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg></button>
  <button class="bt" id="bk" aria-label="Rewind 10 seconds"><svg viewBox="0 0 24 24"><path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8zm-1.1 11h-.9v-4.4l-.9.3v-.7l1.7-.6h.1zm4.3-1.8c0 .3 0 .6-.1.8s-.2.4-.3.5-.3.3-.5.3-.4.1-.6.1-.4 0-.6-.1-.3-.2-.5-.3-.2-.3-.3-.5-.1-.5-.1-.8v-.7c0-.3 0-.6.1-.8s.2-.4.3-.5.3-.3.5-.3.4-.1.6-.1.4 0 .6.1.3.2.5.3.2.3.3.5.1.5.1.8zm-.9-.8v-.5c0-.2 0-.3-.1-.4s-.1-.2-.2-.2-.2-.1-.3-.1-.2 0-.3.1-.1.1-.2.2-.1.2-.1.4v.5c0 .2 0 .3.1.4s.1.2.2.2.2.1.3.1.2 0 .3-.1.1-.1.2-.2.1-.2.1-.4z" transform="translate(0 1)"/></svg></button>
  <div class="pp-w"><div class="tap">Tap to play</div><button class="bt pp" id="pp" aria-label="Play / pause"><svg class="i1" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg><svg class="i2" viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg></button></div>
  <button class="bt" id="fw" aria-label="Forward 10 seconds"><svg viewBox="0 0 24 24"><path d="M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8zm-1.1 11h-.9v-4.4l-.9.3v-.7l1.7-.6h.1zm4.3-1.8c0 .3 0 .6-.1.8s-.2.4-.3.5-.3.3-.5.3-.4.1-.6.1-.4 0-.6-.1-.3-.2-.5-.3-.2-.3-.3-.5-.1-.5-.1-.8v-.7c0-.3 0-.6.1-.8s.2-.4.3-.5.3-.3.5-.3.4-.1.6-.1.4 0 .6.1.3.2.5.3.2.3.3.5.1.5.1.8zm-.9-.8v-.5c0-.2 0-.3-.1-.4s-.1-.2-.2-.2-.2-.1-.3-.1-.2 0-.3.1-.1.1-.2.2-.1.2-.1.4v.5c0 .2 0 .3.1.4s.1.2.2.2.2.1.3.1.2 0 .3-.1.1-.1.2-.2.1-.2.1-.4z" transform="translate(0 1)"/></svg></button>
  <button class="bt sm" id="mt" aria-label="Sound"><svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg></button>
 </div>
 <div class="ly"><div class="lh"><b>LYRICS</b><span>${modeBadge}</span></div>
  <div id="lbox">${lyr.mode === 'none' ? '<div class="empty">No lyrics found for this song.<br>Just enjoy the music.</div>' : '<div class="lw" id="lw"><div class="lt" id="lt"></div></div>'}</div>
 </div>
 <div class="nt" id="st"></div>${note ? `<div class="nt">${esc(note)}</div>` : ''}
</div>
${o.audio ? `<audio id="au" preload="auto" src="${o.audio}"></audio>` : ''}
</div></div>
<script>(function(){
var D=${state};
var $=function(i){return document.getElementById(i)};
var pl=$('pl'),au=$('au'),fil=$('fil'),kn=$('kn'),cur0=$('cur'),dur0=$('dur'),bar=$('bar');
function f(s){s=Math.max(0,Math.floor(s||0));return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2)}
// derive card colors from cover art
try{var im=document.querySelector('.lab img');if(im){var go=function(){try{var c=document.createElement('canvas');c.width=c.height=24;var x=c.getContext('2d');x.drawImage(im,0,0,24,24);var d=x.getImageData(0,0,24,24).data,best=null,bs=-1;
for(var i=0;i<d.length;i+=4){var r=d[i],g=d[i+1],b=d[i+2],mx=Math.max(r,g,b),mn=Math.min(r,g,b),sat=(mx-mn)/(mx||1),sc=sat*(mx/255)*(mx>60?1:0);if(sc>bs){bs=sc;best=[r,g,b]}}
if(best&&bs>.12){var m=Math.max.apply(null,best),k=m<170?170/m:1,a=best.map(function(v){return Math.min(255,Math.round(v*k))});
var s=document.documentElement.style;pl.style.setProperty('--a','rgb('+a.join(',')+')');pl.style.setProperty('--b','rgb('+[a[1],a[2],a[0]].map(function(v){return Math.min(255,v+60)}).join(',')+')')}}catch(e){}};
if(im.complete)go();else im.onload=go}}catch(e){}
// lyrics
var L=D.lyr.lines||[],lt=$('lt'),lw=$('lw'),els=[],act=-1;
if(lt){L.forEach(function(l,i){var e=document.createElement('div');e.className='ln';e.textContent=l.s||'\\u266a';if(D.lyr.mode==='sync')e.onclick=function(){seek(l.t)};lt.appendChild(e);els.push(e)})}
function center(i){if(!els[i]||!lw)return;var e=els[i];var y=e.offsetTop+e.offsetHeight/2-lw.clientHeight/2;lt.style.transform='translateY('+(-Math.max(0,y))+'px)'}
function setAct(i){if(i===act)return;act=i;els.forEach(function(e,k){e.className='ln'+(k===i?' on':k<i?' pst':'')+(k===i&&!L[k].s?' gap':'')});if(i>=0)center(i)}
function idxAt(t){var lo=0,hi=L.length-1,r=-1;while(lo<=hi){var m=(lo+hi)>>1;if(L[m].t<=t+.2){r=m;lo=m+1}else hi=m-1}return r}
function syncLy(t){if(!lt)return;if(D.lyr.mode==='sync')setAct(idxAt(t));else if(D.lyr.mode==='plain'){var tot=D.full||D.clip||1,p=Math.min(1,t/tot),i=Math.min(L.length-1,Math.floor(p*L.length));setAct(i)}}
// player: 1) <audio> element  2) WebAudio fallback (if WebView refuses / stays silent)
var ct=$('ct'),st=$('st'),mode='el',actx=null,abuf=null,asrc=null,aGain=null,aOff=0,aStart=0,aPlaying=false,aLoop=false,aMuted=false,decoding=null,tick=null;
function say(m){if(st)st.textContent=m||''}
function b2ab(uri){var b=atob(uri.slice(uri.indexOf(',')+1)),n=b.length,u=new Uint8Array(n);for(var i=0;i<n;i++)u[i]=b.charCodeAt(i);return u.buffer}
function wa(){
 if(decoding)return decoding;
 decoding=new Promise(function(ok,no){
  try{var AC=window.AudioContext||window.webkitAudioContext;if(!AC)return no(new Error('no WebAudio'));
   actx=actx||new AC();aGain=actx.createGain();aGain.connect(actx.destination);
   var data=b2ab(au.getAttribute('src')),r=actx.decodeAudioData(data,function(b){abuf=b;ok(b)},no);
   if(r&&r.then)r.then(function(b){abuf=b;ok(b)},no)
  }catch(e){no(e)}
 });return decoding}
function dur(){if(mode==='wa')return abuf?abuf.duration:(D.clip||0);var d=au.duration;return isFinite(d)&&d>0?d:(D.clip||D.full||0)}
function cur(){if(mode==='wa')return aPlaying?Math.min(dur(),aOff+(actx.currentTime-aStart)):aOff;return au.currentTime||0}
function isPlaying(){return mode==='wa'?aPlaying:!au.paused}
function waStart(){if(aSrcStop)aSrcStop();asrc=actx.createBufferSource();asrc.buffer=abuf;asrc.connect(aGain);aGain.gain.value=aMuted?0:1;
 var me=asrc;asrc.onended=function(){if(me!==asrc||!aPlaying)return;if(cur()>=dur()-.3){if(aLoop){aOff=0;waStart()}else{aPlaying=false;aOff=0;onEnd()}}};
 asrc.start(0,aOff);aStart=actx.currentTime;aPlaying=true}
function aSrcStop(){try{if(asrc){var s=asrc;asrc=null;s.onended=null;s.stop(0)}}catch(e){}}
function startWA(){mode='wa';say('Loading audio...');return wa().then(function(){return actx.resume()}).then(function(){waStart();say('');onPlay()})}
function onPlay(){pl.className='pl on';ct.className='ct';if(!tick)tick=setInterval(paint,120)}
function onPause(){pl.className='pl'}
function onEnd(){pl.className='pl';aOff=0;if(mode==='el')au.currentTime=0;paint();setAct(-1);if(lt)lt.style.transform='translateY(0)'}
function paint(){var d=dur(),t=cur(),p=d?Math.min(100,t/d*100):0;fil.style.width=p+'%';kn.style.left=p+'%';cur_.textContent=f(t);if(d)dur_.textContent=f(d);syncLy(t)}
var cur_=cur0,dur_=dur0;
function play(){
 if(!au)return;
 if(mode==='wa'){startWA().catch(function(e){ct.className='ct need';say('Audio failed: '+(e&&e.name||e))});return}
 var p;try{p=au.play()}catch(e){p=Promise.reject(e)}
 var t0=au.currentTime,chk=function(){setTimeout(function(){if(mode==='el'&&!au.paused&&au.currentTime-t0<.15){au.pause();startWA().catch(function(e){ct.className='ct need';say('Audio failed: '+(e&&e.name||e))})}},1400)};
 if(p&&p.then)p.then(function(){onPlay();chk()}).catch(function(e){
  if(e&&e.name==='NotAllowedError'&&!userTap){ct.className='ct need';return}
  startWA().catch(function(e2){ct.className='ct need';say('Audio failed: '+(e2&&e2.name||e2)+' / '+(e&&e.name||e))})})
 else{onPlay();chk()}}
function pause(){if(mode==='wa'){if(aPlaying){aOff=cur();aPlaying=false;aSrcStop()}onPause()}else{au.pause();onPause()}}
function seek(t){if(!au)return;var d=dur();t=Math.max(0,Math.min((d||t)-.05,t));
 if(mode==='wa'){aOff=t;if(aPlaying)waStart();else if(abuf){}}else au.currentTime=t;paint();if(!isPlaying())play()}
var userTap=false;
function tap(el,fn){var last=0;var h=function(e){var n=Date.now();if(n-last<350)return;last=n;userTap=true;try{fn(e)}catch(x){say('Error: '+x.message)}};el.addEventListener('click',h);el.addEventListener('touchend',function(e){h(e);if(e.cancelable)e.preventDefault()},{passive:false})}
if(au){
 au.addEventListener('play',function(){if(mode==='el')onPlay()});
 au.addEventListener('pause',function(){if(mode==='el')onPause()});
 au.addEventListener('ended',function(){if(mode==='el')onEnd()});
 au.addEventListener('timeupdate',paint);au.addEventListener('loadedmetadata',paint);au.addEventListener('seeked',paint);
 au.addEventListener('error',function(){if(mode==='el'&&!abuf){say('')}});
 tap($('pp'),function(){isPlaying()?pause():play()});
 tap($('bk'),function(){seek(cur()-10)});
 tap($('fw'),function(){seek(cur()+10)});
 tap($('lp'),function(){aLoop=!aLoop;au.loop=aLoop;$('lp').className='bt sm'+(aLoop?' act':'')});
 tap($('mt'),function(){aMuted=!aMuted;au.muted=aMuted;if(aGain)aGain.gain.value=aMuted?0:1;$('mt').className='bt sm'+(aMuted?' act':'')});
 var drag=false;function at(e){var r=bar.getBoundingClientRect(),x=(e.touches?e.touches[0].clientX:e.clientX)-r.left,p=Math.max(0,Math.min(1,x/r.width)),d=dur();var t=p*d;if(mode==='wa'){aOff=t;if(aPlaying)waStart()}else au.currentTime=t;paint()}
 bar.addEventListener('mousedown',function(e){drag=true;userTap=true;at(e)});bar.addEventListener('touchstart',function(e){drag=true;userTap=true;at(e)},{passive:true});
 window.addEventListener('mousemove',function(e){if(drag)at(e)});window.addEventListener('touchmove',function(e){if(drag)at(e)},{passive:true});
 window.addEventListener('mouseup',function(){drag=false});window.addEventListener('touchend',function(){drag=false});
 setTimeout(play,300)
}else{$('pp').style.opacity='.4';ct.className='ct';say('Audio cannot be embedded in this card.')}
setTimeout(function(){center(Math.max(0,act))},300);paint();
})();</script>`
}


// Pin the card height. Without a fixed height the host measures the content
// while the content measures itself against the bubble width, the bubble keeps
// resizing and the card can end up drawn with no visible page. The wrapper also
// turns the page into a scroll container (#__wrap) so tall content still scrolls.
const lockHeight = (height) => {
  const px = Number(height)
  return '<style>html,body{margin:0;padding:0;height:' + px + 'px;max-height:' + px + 'px;overflow:hidden}'
    + '#__wrap{height:' + px + 'px;overflow-y:auto;-webkit-overflow-scrolling:touch;touch-action:pan-y}</style>'
    + '<script>document.addEventListener("DOMContentLoaded",function(){'
    + 'var w=document.createElement("div");w.id="__wrap";'
    + 'while(document.body.firstChild)w.appendChild(document.body.firstChild);'
    + 'document.body.appendChild(w)});<' + '/script>'
}

// ---------------------------------------------------------------- text mode
// The AIRich HTML card is masked on accounts with the unknown-sender gate (the
// forwarded bubble stays empty), so the default delivery is plain messages that
// every client renders: cover + caption, the audio bubble, then the lyrics
// following along as edits of one message.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function runSyncedLyrics({ client, jid, sentKey, lyrics, name, fullSec, delaySec = 1.2 }) {
  const L = lyrics.lines
  const t0 = Date.now()
  const render = (i) => {
    const g = (k) => (L[k] && L[k].s) || ''
    const rows = []
    if (g(i - 1)) rows.push(`_${g(i - 1)}_`)
    rows.push(`*▶ ${g(i) || '♪'}*`)
    for (const k of [i + 1, i + 2]) if (g(k)) rows.push(g(k))
    return `*LYRICS* • ${name}\n\n${rows.join('\n')}`
  }
  let shownIdx = -1
  let lastEdit = 0
  const endAt = (fullSec || (L[L.length - 1] && L[L.length - 1].t) || 0) + 15
  while (true) {
    await sleep(400)
    const t = (Date.now() - t0) / 1000 - delaySec
    if (t > endAt) return
    let i = -1
    for (let k = 0; k < L.length && L[k].t <= t; k++) i = k
    if (i < 0 || i === shownIdx || Date.now() - lastEdit < 2200) continue
    shownIdx = i
    lastEdit = Date.now()
    try {
      await client.sendMessage(jid, { text: render(i), edit: sentKey })
    } catch (e) {
      console.log('[PLAY3] lyric edit failed:', e.message)
      return
    }
  }
}

async function textMode({ client, jid, m, song, cover, lyrics, title, artist }) {
  const name = title || song.title || 'audio'
  const dur = song.durationSec ? mmss(song.durationSec) : ''
  const line = [artist || song.artist || '', dur].filter(Boolean).join(' • ')
  const extra = lyrics.mode === 'sync' ? '\n\n🎤 Synced lyrics — press play, they follow below'
    : lyrics.mode === 'plain' ? '\n\n🎤 Lyrics below' : ''
  const caption = `*${name}*\n${line}${extra}`
  const coverBuf = cover ? Buffer.from(cover.split(',')[1], 'base64') : null
  if (coverBuf) await client.sendMessage(jid, { image: coverBuf, caption }, { quoted: m })
  else await client.sendMessage(jid, { text: caption }, { quoted: m })

  const ext = song.ext || (String(song.mime || '').includes('mp4') ? 'm4a' : 'mp3')
  await client.sendMessage(jid, {
    audio: song.buffer,
    mimetype: song.mime || 'audio/mpeg',
    ptt: false,
    fileName: `${String(name).slice(0, 60)}.${ext}`
  }, { quoted: m })

  if (lyrics.mode === 'plain') {
    const txt = lyrics.lines.map((x) => x.s).join('\n').replace(/\n{3,}/g, '\n\n').slice(0, 3500)
    await client.sendMessage(jid, { text: `*LYRICS* — ${name}\n\n${txt}` })
    return { mode: 'plain' }
  }
  if (lyrics.mode === 'sync') {
    const sent = await client.sendMessage(jid, { text: `*LYRICS* — ${name}\n\n▶ Press play on the audio above — lyrics follow here.` })
    // detached: the command returns now, the edits continue for the song length
    runSyncedLyrics({ client, jid, sentKey: sent.key, lyrics, name, fullSec: song.durationSec }).catch(() => {})
    return { mode: 'sync' }
  }
  return { mode: 'none' }
}

// ---------------------------------------------------------------- execute
async function execute({ client, jid, m, text, brand, prefix = '.', command = 'play3' }) {
  const query = String(text || '').trim()
  const to = jid || (m && m.key && m.key.remoteJid)
  const react = async (emoji) => { try { await client.sendMessage(to, { react: { text: emoji, key: m.key } }) } catch {} }

  if (!query) {
    return client.sendMessage(to, {
      text: `╭─❏ *🎧 ${command.toUpperCase()} — MUSIC PLAYER*\n` +
        `│▣ Format : *${prefix}${command} <song title / YouTube link>*\n` +
        `│▣ Example: *${prefix}${command} Alan Walker Faded*\n` +
        `│▣ Features: Vinyl Player • Synced Lyrics\n` +
        `╰──────────────❏`
    }, { quoted: m })
  }

  const c = cfg()
  await react('⏳')

  let song = null
  try {
    song = await resolveSong(query)
    if (!song.buffer || song.buffer.length < 20000) throw new Error('audio download was empty')

    const { artist, track } = splitTitle(song.title, song.artist)
    const artUrl = song.artwork || await itunesArtwork(track || song.title, artist || song.artist)

    const [cover, lyrics] = await Promise.all([
      getCover(artUrl),
      getLyrics({ title: track || song.title, artist: artist || song.artist, durationSec: song.durationSec })
    ])

    const titleOut = lyrics.title || track || song.title
    const artistOut = lyrics.artist || artist || song.artist || 'SoundCloud'

    if (!(global.play3 && global.play3.card === true)) {
      const out = await textMode({ client, jid: to, m, song, cover, lyrics, title: titleOut, artist: artistOut })
      await react('✅')
      return { ok: true, mode: 'text', lyrics: out.mode }
    }

    const clip = await makeClip(song.buffer, song.durationSec, c)
    const audioUri = `data:${clip.mime};base64,${clip.data.toString('base64')}`

    const CARD_HEIGHT = 720
    const html = lockHeight(CARD_HEIGHT) + buildHtml({
      title: lyrics.title || track || song.title,
      artist: lyrics.artist || artist || song.artist || 'SoundCloud',
      cover,
      audio: audioUri,
      lyrics,
      fullSec: song.durationSec,
      clipSec: clip.sec || song.durationSec,
      fullAudioSent: c.fallbackAudio === true,
      brand: brand || 'MZAZI XMD'
    })

    const rich = new AIRich(client, { dynamic: true, unsupportedTypeAlert: false })
    rich.addSection({
      view_model: {
        primitive: { __typename: 'GenAIaeacdsnwHtmlPrimitive', payload: html, trusted_sources: [] },
        __typename: 'GenAISingleLayoutViewModel'
      }
    })

    await rich.send(to, {
      quoted: m,
      includesUnifiedResponse: true,
      includesSubmessages: false,
      forwarded: true,
      notification: false,
      // AIRich.send defaults bypassDownload to true: it relays the message and
      // then an identical edit (protocolMessage type 14). On Android that second
      // relay empties the card — the bubble stays but the page is gone. One
      // relay only.
      bypassDownload: false
    })

    if (c.fallbackAudio === true) {
      await client.sendMessage(to, {
        audio: song.buffer,
        mimetype: song.mime || 'audio/mpeg',
        ptt: false,
        fileName: `${(track || song.title || 'audio').slice(0, 80)}.mp3`
      }, { quoted: m })
    }

    await react('✅')
    return { ok: true, bytes: Buffer.byteLength(html) }
  } catch (err) {
    console.log('[PLAY3] card failed:', err && err.message)
    // Fall back to a normal audio message so the song is still delivered.
    if (song && song.buffer && song.buffer.length) {
      try {
        await react('✅')
        await client.sendMessage(to, {
          audio: song.buffer,
          mimetype: song.mime || 'audio/mpeg',
          ptt: false,
          fileName: `${(song.title || 'audio').slice(0, 60)}.${song.ext || 'mp3'}`
        }, { quoted: m })
        return { ok: true, fallback: 'audio' }
      } catch (e2) { console.log('[PLAY3] audio fallback failed:', e2 && e2.message) }
    }
    await react('❌')
    try { await client.sendMessage(to, { text: `❌ Failed to play song: ${(err && err.message) || 'Unknown error'}` }, { quoted: m }) } catch {}
    return { ok: false, error: (err && err.message) || String(err) }
  }
}

module.exports = { execute, buildHtml, makeClip, parseLrc, splitTitle, getLyrics, getCover, resolveSong }
