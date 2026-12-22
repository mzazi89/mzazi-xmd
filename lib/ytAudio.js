// ─────────────────────────────────────────────────────────────────────────────
// YouTube audio resolver — no third-party "downloader API" in the path.
//
// Why this exists: `.play` used to resolve a song through four public proxy
// sites (ytdlpyton/nvlgroup, SaveNow, SaveTube, ytdown.to). All four are now
// unusable — nvlgroup answers "unauthorized, requires X-API-Key", ryzendesu and
// davidcyriltech answer 403/404, cobalt moved its endpoint. The command reported
// "Failed to download the audio" on every title because every provider returned
// nothing. Proxies like these rot every few months; talking to YouTube directly
// removes the dependency.
//
// How it works:
//   1. Search: InnerTube `youtubei/v1/search` (the same key the web player uses).
//   2. Extract: InnerTube `youtubei/v1/player` with the IOS client, falling back
//      to ANDROID_VR. Both return `adaptiveFormats` with plain `url` fields, so
//      no signature (`sig`) or throttling-parameter (`n`) deciphering is needed
//      — the two things that break hand-rolled extractors.
//   3. Download: ranged GETs. A plain GET of a googlevideo URL often stalls after
//      the first few hundred KB; `Range: bytes=start-end` returns 206 and moves.
//
// Deliberately not used: ytdl-core (breaks whenever YouTube changes nsig),
// yt-dlp (needs a binary and a build step, and still trips bot checks).
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const fs = require('fs');
const ytdlp = require('./ytdlp');

const INNERTUBE_KEY = process.env.YT_INNERTUBE_KEY || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const ORIGIN = 'https://www.youtube.com';

// 15 MB: under WhatsApp's 16 MB media ceiling with room for the container.
const MAX_BYTES = Number(process.env.YT_MAX_AUDIO_MB || 15) * 1024 * 1024;
const CHUNK = 1024 * 1024;

// Two clients only. Both return direct audio URLs; a third and fourth added
// ~20 s to every failed attempt without ever succeeding where these two did
// (measured from the Render IP: IOS 403, MWEB 403, ANDROID 403, ANDROID_VR 403).

const CLIENTS = [
  {
    name: 'IOS',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
    ctx: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
    },
  },
  {
    name: 'ANDROID_VR',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip',
    ctx: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.62.27',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12',
      androidSdkVersion: 32,
    },
  },
];

// Search needs the WEB client: its response is the classic `videoRenderer`
// tree, which is where the title/channel/duration live. The IOS client answers
// with a different layout that carries no videoRenderer at all (measured: 20
// renderers on WEB, 0 on IOS for the same query), so it is used only for the
// player call, where it is the client that still hands out direct audio URLs.
const SEARCH_CLIENT = {
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  ctx: { clientName: 'WEB', clientVersion: '2.20250101.00.00' },
};

class YouTubeAudioError extends Error {}

const withTimeout = (ms) => AbortSignal.timeout(ms);

function videoIdFrom(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m =
    s.match(/[?&]v=([\w-]{11})/) ||
    s.match(/youtu\.be\/([\w-]{11})/) ||
    s.match(/\/(?:shorts|embed|live)\/([\w-]{11})/);
  return m ? m[1] : null;
}

function isYouTubeUrl(input) {
  return /^(https?:\/\/)?(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(String(input || '').trim());
}

/** InnerTube search → first video result. */
async function searchMany(query, limit = 5) {
  const client = SEARCH_CLIENT;
  const res = await fetch(`${ORIGIN}/youtubei/v1/search?key=${INNERTUBE_KEY}&prettyPrint=false`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': client.ua,
      'Accept-Language': 'en-US,en;q=0.9',
    },
    body: JSON.stringify({
      context: { client: { ...client.ctx, hl: 'en', gl: 'US' } },
      query,
    }),
    signal: withTimeout(20000),
  });
  if (!res.ok) throw new YouTubeAudioError(`search failed (HTTP ${res.status})`);
  const json = await res.json();

  // Walk the response for videoRenderer nodes; the layout changes often, the
  // renderer key does not. Collect up to `limit` distinct videos in order.
  const found = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || found.length >= limit) return;
    if (node.videoRenderer && node.videoRenderer.videoId) {
      const v = node.videoRenderer;
      if (!seen.has(v.videoId)) {
        seen.add(v.videoId);
        found.push({
          id: v.videoId,
          title: v.title?.runs?.[0]?.text || v.title?.simpleText || 'YouTube audio',
          channel: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || '',
          duration: v.lengthText?.simpleText || '',
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
        });
      }
      return;
    }
    for (const key of Object.keys(node)) {
      walk(node[key]);
      if (found.length >= limit) return;
    }
  };
  walk(json);
  if (!found.length) throw new YouTubeAudioError(`no results for "${query}"`);
  return found;
}

async function search(query) {
  const list = await searchMany(query, 1);
  return list[0];
}

/** Player response → playable audio formats, trying each client until one works. */
async function player(videoId) {
  const errors = [];

  for (const client of CLIENTS) {
    try {
      const res = await fetch(`${ORIGIN}/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': client.ua },
        body: JSON.stringify({
          videoId,
          context: { client: { ...client.ctx, hl: 'en', gl: 'US', utcOffsetMinutes: 180 } },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: withTimeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const json = await res.json();
      const status = json?.playabilityStatus?.status;
      if (status !== 'OK') {
        throw new Error(json?.playabilityStatus?.reason || status || 'not playable');
      }

      const details = json?.videoDetails || {};
      const formats = (json?.streamingData?.adaptiveFormats || []).filter(
        (f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/') && f.url
      );
      if (!formats.length) throw new Error('no audio format with a direct URL');

      // Prefer audio/mp4 (AAC): WhatsApp renders it on every phone. Opus/WebM is
      // the fallback, and only then whatever is left.
      const rank = (f) => {
        const m = String(f.mimeType);
        const container = m.startsWith('audio/mp4') ? 0 : m.startsWith('audio/webm') ? 1 : 2;
        return container * 1000000 - (Number(f.bitrate) || 0);
      };
      const best = formats.slice().sort((a, b) => rank(a) - rank(b))[0];

      return {
        client: client.name,
        clientUa: client.ua,
        url: best.url,
        mime: String(best.mimeType).split(';')[0].trim(),
        bitrate: Number(best.bitrate) || 0,
        size: Number(best.contentLength) || 0,
        title: details.title || '',
        channel: details.author || '',
        seconds: Number(details.lengthSeconds) || 0,
      };
    } catch (e) {
      errors.push(`${client.name}: ${e.message}`);
    }
  }

  throw new YouTubeAudioError(`player extraction failed — ${errors.join('; ')}`);
}

/** Ranged download. Returns the whole file unless it exceeds MAX_BYTES. */
async function download(url, ua, expectedSize) {
  const target = expectedSize > 0 ? Math.min(expectedSize, MAX_BYTES) : MAX_BYTES;
  const chunks = [];
  let received = 0;

  while (received < target) {
    const end = Math.min(received + CHUNK - 1, target - 1);
    const res = await fetch(url, {
      headers: { 'User-Agent': ua, Range: `bytes=${received}-${end}` },
      signal: withTimeout(45000),
    });

    // googlevideo may ignore Range and answer 200 with the whole body; that is
    // still a valid response, we just take what it gave us.
    if (res.status !== 206 && res.status !== 200) {
      throw new YouTubeAudioError(`download failed (HTTP ${res.status})`);
    }

    const want = end - received + 1;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) break;
    chunks.push(buf);
    received += buf.length;
    if (res.status === 200) break; // no range support: body already complete
    // Short read means the range ended early: the file is finished.
    if (buf.length < want) break;
  }

  if (!received) throw new YouTubeAudioError('download returned no bytes');
  return Buffer.concat(chunks, received);
}

/**
 * Fallback: yt-dlp. The repo already ships a wrapper for it
 * (lib/connection/ytdlp.js) that installs the binary on demand, rotates
 * `--extractor-args youtube:player_client=…` when YouTube answers with the
 * "Sign in to confirm you're not a bot" check, and can use cookies the owner
 * uploads. It is slower than InnerTube (a process per download) but it is the
 * path that survives a blocked egress IP.
 */
function mimeOfExt(ext) {
  switch (String(ext || '').toLowerCase()) {
    case 'mp3': return 'audio/mpeg';
    case 'm4a':
    case 'mp4': return 'audio/mp4';
    case 'ogg':
    case 'opus': return 'audio/ogg';
    case 'webm': return 'audio/webm';
    default: return 'audio/mpeg';
  }
}

async function viaYtdlp(input) {
  const trimmed = String(input || "").trim();
  // yt-dlp resolves a search itself; this also avoids our search call when
  // InnerTube already failed for the query form.
  const target = isYouTubeUrl(trimmed) ? trimmed : `ytsearch1:${trimmed}`;
  const got = await ytdlp.audioBuffer(target);
  if (!got || !got.buffer || !got.buffer.length) throw new YouTubeAudioError("yt-dlp produced no file");
  return {
    buffer: got.buffer,
    mime: got.mime || mimeOfExt(got.ext),
    title: (got.title || "").trim() || "YouTube audio",
    channel: "",
    duration: "",
    videoId: videoIdFrom(target) || "",
    sourceUrl: isYouTubeUrl(trimmed) ? trimmed : "",
    bitrate: 0,
    truncated: got.buffer.length >= MAX_BYTES,
    client: "yt-dlp",
  };
}

/**
 * Resolve a query or URL to a downloadable audio buffer.
 * InnerTube first (fast, no child process), yt-dlp when the IP is refused.
 * @returns {Promise<{buffer: Buffer, mime: string, title: string, channel: string,
 *   duration: string, videoId: string, sourceUrl: string, truncated: boolean}>}
 */
async function resolveAudio(input) {
  try {
    return await resolveInnerTube(input);
  } catch (direct) {
    // yt-dlp uses the same YouTube endpoints with the same (absent) credential,
    // so on a refused IP it fails identically — after ten times as long. Measured
    // on this server: InnerTube 403 in ~2 s, yt-dlp bot-check after ~55 s. Fail
    // now and say why, instead of making the user wait a minute for the same
    // answer.
    // yt-dlp talks to the same endpoints with the same (absent) credential, so
    // on a refused IP it fails identically — after a minute of trying. Say so
    // now unless a cookies file exists that could actually help.
    const refused = /40[13]|forbidden|not a bot|confirm you/i.test(direct.message);
    if (refused) {
      const path = require("path");
      const cookies = path.join(__dirname, "..", "bin", "cookies.txt");
      if (!fs.existsSync(cookies)) {
        throw new YouTubeAudioError(`${direct.message} · no cookies.txt at bin/cookies.txt`);
      }
    }
    try {
      return await viaYtdlp(input);
    } catch (fallback) {
      throw new YouTubeAudioError(`${direct.message} · yt-dlp: ${fallback.message}`);
    }
  }
}

async function resolveInnerTube(input) {
  let video;
  if (isYouTubeUrl(input)) {
    const id = videoIdFrom(input);
    if (!id) throw new YouTubeAudioError('that YouTube link has no video id');
    video = { id, title: '', channel: '', duration: '', url: `https://www.youtube.com/watch?v=${id}` };
  } else {
    video = await search(input);
  }

  const stream = await player(video.id);
  const buffer = await download(stream.url, stream.clientUa, stream.size);

  const seconds = stream.seconds || 0;
  return {
    buffer,
    mime: stream.mime,
    title: video.title || stream.title || 'YouTube audio',
    channel: video.channel || stream.channel || '',
    duration: video.duration || (seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''),
    videoId: video.id,
    sourceUrl: video.url,
    bitrate: stream.bitrate,
    truncated: stream.size > MAX_BYTES,
    client: stream.client,
  };
}

module.exports = {
  resolveAudio,
  searchMany,
  resolveInnerTube,
  viaYtdlp,
  search,
  player,
  videoIdFrom,
  isYouTubeUrl,
  YouTubeAudioError,
  MAX_BYTES,
};
