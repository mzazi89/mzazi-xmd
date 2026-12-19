// MZAZI XMD — the small catalog picture that rides with a reply.
//
// Every reply is a catalog entry: one small rendered card (this file) plus the
// entry's own text. The picture is what makes a reply look like a catalogue item
// instead of a bare bubble, and it is drawn as an ordinary image message — not a
// rich-response card — so it shows up in place instead of asking to be downloaded.
//
// The card is deliberately small (720×420, JPEG) because it is uploaded on every
// reply: the same reasoning as lib/replyImage.js. What it carries is the entry's
// own headline, so two different commands never show the same picture.

'use strict';

let canvasLib = null;
try {
  canvasLib = require('canvas');
} catch (e) {
  canvasLib = null;
}

const JPEG_QUALITY = 78;
const MAX_CACHE = 80;
const cache = new Map();

function themeFor() {
  try {
    return require('./theme');
  } catch (e) {
    return null;
  }
}

/** One line of text, clipped to a width the card can hold. */
function clip(text, max) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/**
 * Draw the catalog card for one reply.
 *
 * Returns a Buffer (JPEG) or null when canvas is unavailable or drawing fails —
 * a picture must never be the reason a reply fails to send.
 */
function render({ botName, badge, accent, accent2, background, item, summary, footer, width, height }) {
  if (!canvasLib || !canvasLib.createCanvas) return null;

  // Drawn in a 720x420 design space; a smaller width/height simply scales it
  // down (the event-invite thumbnail is the same card at 300x175).
  const W = Number(width) || 720;
  const H = Number(height) || 420;
  const A = accent || '#4c7dfc';
  const A2 = accent2 || A;
  const bg = Array.isArray(background) && background.length >= 3
    ? background
    : ['#050914', '#0b1327', '#050914'];

  const key = `cat:${W}x${H}|${botName}|${item}|${summary}|${A}|${A2}|${footer}`;
  if (cache.has(key)) return cache.get(key);

  try {
    const c = canvasLib.createCanvas(W, H);
    const ctx = c.getContext('2d');
    ctx.scale(W / 720, H / 420);

    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, bg[0]);
    grad.addColorStop(0.55, bg[1]);
    grad.addColorStop(1, bg[2]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Two brand blooms for depth.
    ctx.globalAlpha = 0.08;
    ctx.fillStyle = A;
    ctx.beginPath(); ctx.arc(W - 70, 60, 150, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(60, H - 40, 110, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;

    // Accent rules, top and bottom.
    const bar = ctx.createLinearGradient(0, 0, W, 0);
    bar.addColorStop(0, A);
    bar.addColorStop(0.5, A2);
    bar.addColorStop(1, A);
    ctx.fillStyle = bar;
    ctx.fillRect(0, 0, W, 6);
    ctx.fillRect(0, H - 6, W, 6);

    // Catalog stamp and the bot's name.
    ctx.textAlign = 'left';
    ctx.font = 'bold 22px Arial';
    ctx.fillStyle = A2;
    ctx.fillText('CATALOG', 44, 62);

    ctx.font = 'bold 26px Arial';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fillText(clip(String(botName || 'MZAZI XMD').toUpperCase(), 22), 44, 100);

    // The item itself — the one thing that identifies this entry.
    ctx.font = 'bold 58px Arial';
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = A;
    ctx.shadowBlur = 18;
    ctx.fillText(clip(item || 'reply', 16), 44, 200);
    ctx.shadowBlur = 0;

    // The entry's one-line summary.
    ctx.font = '22px Arial';
    ctx.fillStyle = 'rgba(255,255,255,0.74)';
    ctx.fillText(clip(summary, 34), 44, 262);

    // Footer line: brand + site.
    ctx.font = '19px Arial';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText(clip(footer || 'mzazi.shop', 38), 44, 302);

    // ── the rendering: a small framed thumbnail of the entry ────────────────
    // Rounded panel, a caption bar, then mock copy lines and a little bar chart.
    const px = 452, py = 112, pw = 224, ph = 238;
    ctx.globalAlpha = 0.06;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 22); else ctx.rect(px, py, pw, ph);
    ctx.fill();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = A2;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 22); else ctx.rect(px, py, pw, ph);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // caption bar
    ctx.fillStyle = A;
    ctx.globalAlpha = 0.85;
    const barW = 84;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(px + 20, py + 20, barW, 12, 6); else ctx.rect(px + 20, py + 20, barW, 12);
    ctx.fill();
    ctx.globalAlpha = 1;

    // mock copy lines, shrinking like a paragraph
    const lines = [0.92, 0.78, 0.86, 0.6];
    lines.forEach((v, i) => {
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = '#ffffff';
      const lw = (pw - 40) * v;
      const ly = py + 52 + i * 20;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(px + 20, ly, lw, 8, 4); else ctx.rect(px + 20, ly, lw, 8);
      ctx.fill();
    });
    ctx.globalAlpha = 1;

    // the little bar chart
    const bars = [0.42, 0.68, 0.35, 0.88, 0.55, 0.74];
    bars.forEach((v, i) => {
      const bh = Math.round(70 * v);
      ctx.fillStyle = i % 2 ? A2 : A;
      ctx.globalAlpha = 0.75;
      ctx.fillRect(px + 24 + i * 30, py + ph - 26 - bh, 16, bh);
    });
    ctx.globalAlpha = 1;

    const out = c.toBuffer('image/jpeg', { quality: JPEG_QUALITY });
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(key, out);
    return out;
  } catch (e) {
    return null;
  }
}

/** Build the picture for one reply; never throws. */
function picture({ botPhoneNum = '', botName = '', item = '', summary = '', footer = '', width, height } = {}) {
  try {
    const theme = themeFor();
    return render({
      width,
      height,
      botName: botName || (theme ? theme.name : 'MZAZI XMD'),
      badge: theme ? theme.badge : '',
      accent: theme ? theme.accent : '',
      accent2: theme ? theme.accent2 : '',
      background: theme ? theme.background : null,
      item,
      summary,
      footer: footer || 'mzazi.shop · ' + (botPhoneNum ? '+' + botPhoneNum : 'MZAZI TECH'),
    });
  } catch (e) {
    return null;
  }
}

module.exports = { picture, render, clip };
