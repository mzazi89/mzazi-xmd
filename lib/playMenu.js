'use strict'
// ─────────────────────────────────────────────────────────────────────────────
// MZAZI XMD — .play option menu
//
// .play sends the song details with five tap options:
//   1. mp3 audio      → audio bubble (.mp3)
//   2. mp3 file       → .mp3 document
//   3. mp4 video      → video with the cover as the still
//   4. mp4 video file → .mp4 document
//   5. lyrics         → LRCLIB lyrics as text
//
// A tap comes back as the button id (`.playdl <token> <action>` in DMs) or, in
// groups, as the label text. case.js maps the label back into the same command.
// Sessions live in memory for 30 minutes.
// ─────────────────────────────────────────────────────────────────────────────
const axios = require('axios')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { sendButtonMessage } = require('./buttons')

let p3 = null
try { p3 = require('./play3') } catch (e) { p3 = null }

const SESSIONS = new Map() // token -> { audio, ts, mp3, mp4, cover }
const LAST = new Map() // chat jid -> token
const TTL = 30 * 60 * 1000

function prune() {
  const now = Date.now()
  for (const [k, v] of SESSIONS) if (now - v.ts > TTL) SESSIONS.delete(k)
  for (const [c, t] of LAST) {
    const s = SESSIONS.get(t)
    if (!s || now - s.ts > TTL) LAST.delete(c)
  }
}

const fmt = (sec) => {
  sec = Math.max(0, Math.round(Number(sec) || 0))
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

const ACTIONS = [
  { key: 'mp3audio', label: 'mp3 audio' },
  { key: 'mp3file', label: 'mp3 file' },
  { key: 'mp4video', label: 'mp4 video' },
  { key: 'mp4videofile', label: 'mp4 video file' },
  { key: 'lyrics', label: 'lyrics' }
]
const ACTION_KEYS = ACTIONS.map((a) => a.key)

function detailsText(audio) {
  const lines = []
  lines.push(`🎵 *${audio.title || 'Audio'}*`)
  if (audio.artist) lines.push(`👤 ${audio.artist}`)
  if (audio.note) lines.push(audio.note)
  const d = Math.round((audio.durationMs || 0) / 1000)
  if (d) lines.push(`⏱ ${fmt(d)}`)
  return lines.join('\n')
}

// ── ffmpeg ──────────────────────────────────────────────────────────────────
function ffmpegRun(args, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    let stderr = ''
    let proc
    try {
      proc = spawn('ffmpeg', ['-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) {
      return reject(e.code === 'ENOENT' ? new Error('ffmpeg not installed') : e)
    }
    const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} ; reject(new Error('ffmpeg timeout')) }, timeoutMs)
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-800) })
    proc.on('error', (e) => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error('ffmpeg not installed') : e) })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`ffmpeg ${code}: ${stderr.trim().split('\n').slice(-2).join(' | ')}`))
      resolve()
    })
  })
}

async function getMp3(s) {
  if (s.mp3) return s.mp3
  const a = s.audio
  if ((a.mime === 'audio/mpeg' || a.ext === 'mp3') && a.buffer && a.buffer.length) {
    s.mp3 = a.buffer
    return s.mp3
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playmenu-'))
  const inp = path.join(dir, `in.${a.ext || 'm4a'}`)
  const out = path.join(dir, 'out.mp3')
  try {
    fs.writeFileSync(inp, a.buffer)
    await ffmpegRun(['-i', inp, '-vn', '-map_metadata', '-1', '-c:a', 'libmp3lame', '-b:a', '192k', out], 120000)
    s.mp3 = fs.readFileSync(out)
    return s.mp3
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

async function getMp4(s) {
  if (s.mp4) return s.mp4
  const a = s.audio
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playmenu-'))
  const inp = path.join(dir, `in.${a.ext || 'mp3'}`)
  const out = path.join(dir, 'out.mp4')
  try {
    fs.writeFileSync(inp, a.buffer)
    let args
    if (s.cover && s.cover.length) {
      const img = path.join(dir, 'cover.jpg')
      fs.writeFileSync(img, s.cover)
      args = ['-loop', '1', '-framerate', '1', '-i', img, '-i', inp]
    } else {
      args = ['-f', 'lavfi', '-i', 'color=c=black:s=640x640:r=1', '-i', inp]
    }
    args.push(
      '-vf', 'scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2:color=black',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-r', '1',
      '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', out
    )
    await ffmpegRun(args, 240000)
    s.mp4 = fs.readFileSync(out)
    return s.mp4
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// ── cover ───────────────────────────────────────────────────────────────────
async function coverBuffer(audio) {
  let url = audio.artwork || ''
  if (!url && p3 && p3.getCover) {
    // no artwork on the track — let play3's iTunes lookup find one
    try {
      const sc = require('./soundcloud')
      if (sc && typeof sc.artworkFor === 'function') url = await sc.artworkFor(audio.title, audio.artist)
    } catch {}
  }
  if (!url) return null
  const variants = [url, url.replace('-t500x500', '-large'), url.replace('-t500x500', '-t200x200')]
  for (const u of variants) {
    try {
      if (p3 && p3.getCover) {
        const du = await p3.getCover(u) // already resized to a 360px jpeg data URI
        if (du && du.includes(',')) return Buffer.from(du.split(',')[1], 'base64')
      }
      const r = await axios.get(u, { responseType: 'arraybuffer', timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0' } })
      if (r.data && r.data.length) return Buffer.from(r.data)
    } catch {}
  }
  return null
}

// ── send the details + buttons ──────────────────────────────────────────────
async function send({ client, jid, m, audio, botName, prefix = '.' }) {
  const cmdPrefix = prefix || '.'
  prune()
  const token = crypto.randomBytes(3).toString('hex')
  const s = { audio, ts: Date.now(), mp3: null, mp4: null, cover: null }
  SESSIONS.set(token, s)
  LAST.set(jid, token)

  const cover = await coverBuffer(audio).catch(() => null)
  if (cover) s.cover = cover

  const body = `${detailsText(audio)}\n\n*Choose a format below* 👇`

  // The buttons come from settings/MessageBuilderNew.js (native flow reply
  // buttons). The legacy interactive message from lib/buttons.js is refused by
  // current WhatsApp builds ("your version of WhatsApp doesn't support it").
  try {
    const { Button } = require('../settings/MessageBuilderNew.js')
    const b = new Button(client)
    if (cover) b.setImage(cover)
    b.setBody(body)
    b.setFooter(`© ${botName || 'MZAZI XMD'}`)
    for (const a of ACTIONS) b.addReply(a.label, `${cmdPrefix}playdl ${token} ${a.key}`)
    await b.send(jid)
    console.log(`[PLAY] button card sent (MessageBuilderNew), cover ${cover ? cover.length : 'none'} bytes`)
    return token
  } catch (e) {
    console.log(`[PLAY] Button card failed (${e.message}) — falling back`)
  }

  if (cover) {
    await client.sendMessage(jid, { image: cover, caption: body }, { quoted: m })
  } else {
    await client.sendMessage(jid, { text: body }, { quoted: m })
  }
  const buttons = ACTIONS.map((a) => ({ id: `${cmdPrefix}playdl ${token} ${a.key}`, text: a.label }))
  await sendButtonMessage(client, jid, {
    text: '🎧 Pick a format:',
    footer: `© ${botName || 'MZAZI XMD'}`,
    buttons,
    skipImage: true
  })
  return token
}

// ── deliver a tapped option ─────────────────────────────────────────────────
async function deliver({ client, jid, m, token, action }) {
  prune()
  let s = null
  if (token && token !== 'last') s = SESSIONS.get(String(token)) || null
  if (!s) {
    const last = LAST.get(jid)
    if (last) s = SESSIONS.get(last) || null
  }
  if (!s) {
    await client.sendMessage(jid, { text: '⌛ This play menu has expired — send .play again.' }, { quoted: m })
    return { ok: false, reason: 'expired' }
  }
  const act = String(action || '').toLowerCase()
  if (!ACTION_KEYS.includes(act)) return { ok: false, reason: 'unknown action' }

  const audio = s.audio
  const base = String(audio.title || 'audio').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'audio'
  const react = async (e) => { try { await client.sendMessage(jid, { react: { text: e, key: m.key } }) } catch {} }
  if (m && m.key) await react('⏳')

  try {
    if (act === 'mp3audio') {
      const mp3 = await getMp3(s)
      await client.sendMessage(jid, { audio: mp3, mimetype: 'audio/mpeg', ptt: false, fileName: `${base}.mp3` }, { quoted: m })
    } else if (act === 'mp3file') {
      const mp3 = await getMp3(s)
      await client.sendMessage(jid, { document: mp3, mimetype: 'audio/mpeg', fileName: `${base}.mp3` }, { quoted: m })
    } else if (act === 'mp4video') {
      const mp4 = await getMp4(s)
      await client.sendMessage(jid, { video: mp4, mimetype: 'video/mp4', caption: `🎵 ${audio.title || base}${audio.artist ? ` — ${audio.artist}` : ''}`, fileName: `${base}.mp4` }, { quoted: m })
    } else if (act === 'mp4videofile') {
      const mp4 = await getMp4(s)
      await client.sendMessage(jid, { document: mp4, mimetype: 'video/mp4', fileName: `${base}.mp4`, caption: `🎬 ${audio.title || base}${audio.artist ? ` — ${audio.artist}` : ''}` }, { quoted: m })
    } else if (act === 'lyrics') {
      let ly = { mode: 'none', lines: [] }
      if (p3 && p3.getLyrics) {
        ly = await p3.getLyrics({ title: audio.title, artist: audio.artist, durationSec: Math.round((audio.durationMs || 0) / 1000) })
      }
      if (ly.mode === 'none' || !ly.lines || !ly.lines.length) {
        await client.sendMessage(jid, { text: `📖 No lyrics found for *${audio.title || base}*.` }, { quoted: m })
      } else {
        const body = ly.lines.map((x) => x.s).filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').slice(0, 3500)
        await client.sendMessage(jid, { text: `📖 *LYRICS* — ${ly.title || audio.title || base}${ly.artist || audio.artist ? `\n👤 ${ly.artist || audio.artist}` : ''}\n\n${body}` }, { quoted: m })
      }
    }
    if (m && m.key) await react('✅')
    return { ok: true, action: act }
  } catch (e) {
    console.log('[PLAYDL] failed', act, e.message)
    try { await client.sendMessage(jid, { text: `❌ ${act}: ${e.message}` }, { quoted: m }) } catch {}
    if (m && m.key) await react('❌')
    return { ok: false, error: e.message }
  }
}

module.exports = { send, deliver, ACTIONS, ACTION_KEYS }
