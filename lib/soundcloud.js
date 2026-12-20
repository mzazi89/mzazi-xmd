// MZAZI XMD — SoundCloud source for .play.
//
// YouTube is off the table for this host: the panel's IP (Oracle Cloud
// Johannesburg) gets "Sign in to confirm you're not a bot" from every InnerTube
// client and from yt-dlp, and the pack's public APIs (nexray, ymcdn, drexapp,
// dreadedsite, nexoracle) are dead. SoundCloud does not apply that check, so
// the audio comes from there.
//
// No API key: the public client_id is read from soundcloud.com's own JS bundle
// and cached. Streams are HLS (fMP4) — init.mp4 + .m4s segments, which joined
// in order are a plain .m4a WhatsApp plays. No ffmpeg needed.

'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const CACHE_FILE = path.join(__dirname, '..', 'bin', 'sc_client.json');
const API = 'https://api-v2.soundcloud.com';

let clientCache = null;

function readCachedClient() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (j && j.id) return j;
  } catch (e) {}
  return null;
}

async function scrapeClientId() {
  const html = (await axios.get('https://soundcloud.com/', { headers: { 'User-Agent': UA }, timeout: 25000 })).data;
  const assets = Array.from(new Set(String(html).match(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g) || []));
  for (const asset of assets.slice(0, 12)) {
    try {
      const js = (await axios.get(asset, { headers: { 'User-Agent': UA }, timeout: 25000 })).data;
      const m = String(js).match(/client_id\s*:\s*"([A-Za-z0-9]{32})"/);
      if (m) return m[1];
    } catch (e) {}
  }
  return null;
}

async function clientId(force = false) {
  if (!force) {
    if (clientCache) return clientCache;
    const cached = readCachedClient();
    if (cached && Date.now() - cached.at < 12 * 3600 * 1000) {
      clientCache = cached.id;
      return clientCache;
    }
  }
  const id = await scrapeClientId();
  if (!id) throw new Error('SoundCloud client id not found');
  clientCache = id;
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ id, at: Date.now() }));
  } catch (e) {}
  return id;
}

async function apiGet(url, params = {}, retry = true) {
  const cid = await clientId();
  const res = await axios.get(url, {
    params: { ...params, client_id: cid },
    headers: { 'User-Agent': UA },
    timeout: 30000,
  });
  if (res.status !== 200 && retry) {
    clientCache = null;
    return apiGet(url, params, false);
  }
  return res.data;
}

/** Search tracks for a free-text query. */
async function search(query, limit = 8) {
  const data = await apiGet(`${API}/search/tracks`, { q: query, limit });
  return (data.collection || []).filter((t) => t && t.id && t.title);
}

const tokens = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2);

function pick(tracks, query) {
  const want = tokens(query);
  const score = (t) => {
    const have = tokens(`${t.title} ${(t.user || {}).username || ''}`);
    let s = 0;
    for (const w of want) if (have.includes(w)) s += 2;
    if (String(t.title || '').toLowerCase().trim() === String(query).toLowerCase().trim()) s += 6;
    if (t.streamable === false) s -= 20;
    if (t.policy && t.policy !== 'ALLOW') s -= 20;
    if (t.access && t.access !== 'playable') s -= 5;
    return s;
  };
  return [...tracks].sort((a, b) => score(b) - score(a))[0];
}

function parsePlaylist(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let init = null;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) init = new URL(m[1], baseUrl).href;
    } else if (!line.startsWith('#')) {
      segments.push(new URL(line, baseUrl).href);
    }
  }
  return { init, segments };
}

async function fetchBuf(url, timeout = 60000) {
  const res = await axios.get(url, { responseType: 'arraybuffer', headers: { 'User-Agent': UA }, timeout });
  return Buffer.from(res.data);
}

async function downloadHls(playlistUrl) {
  const text = (await axios.get(playlistUrl, { headers: { 'User-Agent': UA }, timeout: 30000 })).data;
  const { init, segments } = parsePlaylist(text, playlistUrl);
  if (!init && !segments.length) throw new Error('empty SoundCloud playlist');

  const parts = new Array((init ? 1 : 0) + segments.length);
  const urls = [...(init ? [init] : []), ...segments];
  if (init) parts[0] = await fetchBuf(init);

  const CONCURRENCY = 6;
  let idx = init ? 1 : 0;

  async function worker() {
    while (idx < urls.length) {
      const mine = idx++;
      parts[mine] = await fetchBuf(urls[mine]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));
  return Buffer.concat(parts.filter(Boolean));
}

/**
 * Resolve a track to a playable buffer.
 * → { buffer, title, artist, durationMs, mime, ext, url }
 */
async function resolveTrack(track) {
  const cid = await clientId();
  const full = await apiGet(`${API}/tracks/${track.id}`);
  if (full.policy && full.policy !== 'ALLOW') throw new Error('SoundCloud track not streamable');
  const trs = (full.media && full.media.transcodings) || [];
  if (!trs.length) throw new Error('no SoundCloud transcodings');

  // progressive first (plain MP3), else HLS (fMP4 → .m4a)
  let picked = trs.find((t) => t.format && t.format.protocol === 'progressive' && !t.snipped);
  if (!picked) picked = trs.find((t) => t.format && t.format.protocol === 'hls' && !t.snipped) || trs[0];

  const streamInfo = (await axios.get(picked.url, { params: { client_id: cid }, headers: { 'User-Agent': UA }, timeout: 30000 })).data;
  if (!streamInfo || !streamInfo.url) throw new Error('SoundCloud gave no stream URL');

  let buffer;
  let mime;
  let ext;
  if (picked.format.protocol === 'progressive') {
    buffer = await fetchBuf(streamInfo.url, 120000);
    mime = 'audio/mpeg';
    ext = 'mp3';
  } else {
    buffer = await downloadHls(streamInfo.url);
    mime = 'audio/mp4';
    ext = 'm4a';
  }
  if (!buffer || buffer.length < 20000) throw new Error('SoundCloud returned a tiny file');

  return {
    buffer,
    title: full.title || track.title || 'SoundCloud track',
    artist: (full.user && full.user.username) || (track.user && track.user.username) || '',
    durationMs: full.duration || track.duration || 0,
    mime,
    ext,
    url: full.permalink_url || track.permalink_url || '',
    artwork: String(full.artwork_url || (full.user && full.user.avatar_url) || track.artwork_url || '').replace('-large', '-t500x500'),
    client: 'soundcloud',
  };
}

const clock = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Search + resolve in one go. */
async function play(query) {
  const tracks = await search(query);
  if (!tracks.length) throw new Error(`No SoundCloud results for "${query}"`);
  const best = pick(tracks, query);

  let lastErr = null;
  // The top pick can be unstreamable (go+ / region) — try the next few.
  for (const t of [best, ...tracks.filter((x) => x.id !== best.id)].slice(0, 3)) {
    try {
      const out = await resolveTrack(t);
      return { ...out, duration: clock(out.durationMs) };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('SoundCloud could not stream that track');
}

module.exports = { play, search, resolveTrack, clientId, clock };
