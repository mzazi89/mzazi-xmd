// MZAZI XMD — yt-dlp engine for YouTube audio.
//
// Lifted from the "Cursed Lords" pack's lib/connection/ytdlp.js and trimmed to
// what .play needs: find or install the yt-dlp binary, try the player-client
// strategies that get past YouTube's bot check, and hand back a file.
//
// The pack's .play resolved audio through api.nexray.eu.cc (returns "Gagal
// mengkonversi ke MP3" today) with a d.ymcdn.org fallback (empty responses) —
// neither answers any more, so the resolver here is yt-dlp itself, with those
// two kept only as a last resort in the command body.
//
// Binary is looked for in ./bin/yt-dlp, then PATH, then python -m yt_dlp; if
// none is present the official GitHub release is fetched into ./bin.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const { spawn, spawnSync } = require('child_process');

const BIN_DIR = path.join(__dirname, '..', 'bin');
const MAX_MINUTES = 12;
const MAX_MB = 40;

let resolved;
let installing = null;
let ffmpegOk;

const hasFfmpeg = () => (ffmpegOk ??= spawnSync('ffmpeg', ['-version']).status === 0);

function assetName() {
  if (process.platform === 'win32') return 'yt-dlp.exe';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'linux') {
    return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : process.arch === 'x64' ? 'yt-dlp_linux' : null;
  }
  return null;
}

const localBin = () => path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

function works(cmd, pre = []) {
  try {
    const r = spawnSync(cmd, [...pre, '--version'], { timeout: 20000, encoding: 'utf8' });
    return r.status === 0 ? String(r.stdout).trim() : null;
  } catch (e) {
    return null;
  }
}

function find() {
  if (resolved) return resolved;
  const list = [];
  if (fs.existsSync(localBin())) list.push({ cmd: localBin(), pre: [] });
  list.push({ cmd: 'yt-dlp', pre: [] }, { cmd: 'python3', pre: ['-m', 'yt_dlp'] }, { cmd: 'python', pre: ['-m', 'yt_dlp'] });
  for (const c of list) {
    const v = works(c.cmd, c.pre);
    if (v) return (resolved = { ...c, version: v });
  }
  return null;
}

async function install() {
  const asset = assetName();
  if (!asset) throw new Error('yt-dlp windows/arch not supported for auto-install');
  installing ??= (async () => {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    const tmp = `${localBin()}.download`;
    const res = await axios.get(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`, {
      responseType: 'arraybuffer',
      timeout: 300000,
      maxRedirects: 8,
    });
    fs.writeFileSync(tmp, Buffer.from(res.data));
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, localBin());
    resolved = null;
    const found = find();
    if (!found) throw new Error('yt-dlp downloaded but will not run on this system');
    return found;
  })().finally(() => {
    installing = null;
  });
  return installing;
}

async function ensure() {
  const f = find();
  if (f) return f;
  return install();
}

function jsRuntimeArgs() {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 22 ? ['--js-runtimes', `node:${process.execPath}`] : [];
}

// Two yt-dlp processes at a time is plenty for one bot.
let active = 0;
const waiters = [];
async function slot() {
  if (active >= 2) await new Promise((r) => waiters.push(r));
  active++;
  return () => {
    active--;
    waiters.shift()?.();
  };
}

function exec(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin.cmd, [...bin.pre, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch (e) {}
      reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT', stderr: err }));
    }, timeoutMs);
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(Object.assign(new Error(`yt-dlp exited ${code}`), { code, stderr: err, stdout: out }));
    });
  });
}

const BOT_CHECK = /not a bot|confirm you.?re not a bot|Sign in to confirm/i;

/** Turn yt-dlp's stderr into one sentence a WhatsApp user can act on. */
function explain(e) {
  const s = `${e.stderr || ''}\n${e.stdout || ''}\n${e.message || ''}`;
  if (e.code === 'TIMEOUT') return 'Download took too long — try a shorter track.';
  if (BOT_CHECK.test(s)) return 'YouTube asked this server to sign in (bot check). Owner: add cookies at ./bin/cookies.txt and try again.';
  if (/Private video|Video unavailable|has been removed|not available|members-only/i.test(s)) return 'That video is private, removed or region-locked.';
  if (/age-restricted|confirm your age/i.test(s)) return 'That video is age-restricted and needs cookies.';
  if (/HTTP Error 429|Too Many Requests/i.test(s)) return 'YouTube is rate-limiting this server — try again in a few minutes.';
  if (/does not pass filter/i.test(s)) return `Track is longer than ${MAX_MINUTES} minutes.`;
  if (/larger than max-filesize|File is larger/i.test(s)) return `File is larger than ${MAX_MB} MB.`;
  if (e.code === 'ENOENT') return 'yt-dlp is not installed and could not be downloaded.';
  return 'Download failed. Please try again later.';
}

function cleanupBase(id) {
  try {
    for (const f of fs.readdirSync(os.tmpdir())) if (f.startsWith(id)) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  } catch (e) {}
}

const MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  webm: 'audio/webm',
  opus: 'audio/ogg',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
};

/**
 * Download the best audio for a YouTube URL and return it as a Buffer.
 * → { buffer, title, ext, mime }
 */
async function audioBuffer(url) {
  const bin = await ensure();
  const ff = hasFfmpeg();
  const id = `mz-ytdl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const base = path.join(os.tmpdir(), id);
  const cookies = path.join(BIN_DIR, 'cookies.txt');
  const cookieArgs = fs.existsSync(cookies) ? ['--cookies', cookies] : [];

  const format = ff
    ? ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '128K']
    : ['-f', 'bestaudio[ext=m4a]/bestaudio'];

  const common = [
    '--no-playlist', '--no-warnings', '--no-mtime',
    '--socket-timeout', '20', '--retries', '2',
    '--max-filesize', `${MAX_MB}M`,
    '--match-filter', `duration<=?${MAX_MINUTES * 60}`,
    '--print', 'after_move:%(title)s',
    ...format,
    ...cookieArgs,
    '-o', `${base}.%(ext)s`,
    '--', url,
  ];

  const isYt = /(^|\/\/|\.)(youtube\.com|youtu\.be)(\/|$)/i.test(url);
  const strategies = !isYt
    ? [[]]
    : [
        [],
        ['--extractor-args', 'youtube:player_client=tv,web_safari'],
        ['--extractor-args', 'youtube:player_client=default,-visionos'],
        ['--extractor-args', 'youtube:player_client=android_vr,tv'],
        ['--extractor-args', 'youtube:player_client=ios,mweb'],
      ];

  const release = await slot();
  let out = null;
  let lastErr = null;
  try {
    for (let i = 0; i < strategies.length; i++) {
      const args = [...extra(isYt), ...strategies[i], ...common];
      try {
        out = await exec(bin, [...jsRuntimeArgs(), ...args], 180000);
        lastErr = null;
        if (i > 0) console.log(`[YTDLP] audio ok with strategy #${i + 1}`);
        break;
      } catch (e) {
        lastErr = e;
        cleanupBase(id);
        const why = `${e.stderr || ''}${e.stdout || ''}`;
        if (!BOT_CHECK.test(why) || i === strategies.length - 1) break;
      }
    }
  } finally {
    release();
  }
  if (lastErr) throw new Error(explain(lastErr));

  const files = fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith(id) && !/\.(part|ytdl|temp)$/i.test(f))
    .sort()
    .map((f) => path.join(os.tmpdir(), f))
    .filter((f) => { try { return fs.statSync(f).size > 0; } catch (e) { return false; } });

  if (!files.length) {
    cleanupBase(id);
    throw new Error('No file was produced. Try again, or a shorter video.');
  }

  const file = files[0];
  const ext = path.extname(file).slice(1).toLowerCase();
  const title = String(out.out || '').split('\n').map((s) => s.trim()).find(Boolean) || 'audio';
  const buffer = fs.readFileSync(file);
  cleanupBase(id);
  return { buffer, title, ext, mime: MIME[ext] || 'audio/mpeg' };
}

function extra(isYt) {
  return isYt ? ['--force-ipv4'] : [];
}

/** Quick health check for .play diagnostics. */
async function status() {
  const f = find();
  return { installed: !!f, version: f?.version || null, ffmpeg: hasFfmpeg() };
}

module.exports = { audioBuffer, ensure, find, status, hasFfmpeg, explain };
