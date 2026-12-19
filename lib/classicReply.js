// MZAZI XMD — the classic reply frame, as plain text.
//
// The bot's replies are meant to look like the MZAZI house style that the menus
// already use: heavy box drawing, a bold-caps title, `┃` gutters, labelled
// sections and a closing rule. That look used to be delivered inside an AIRich
// "rich response" card, which phones rendered as a media bubble asking to be
// downloaded. This module draws the same thing out of characters, so it travels
// as an ordinary chat message and is readable the moment it lands.
//
// Kept free of any bot runtime dependency (no socket, no config, no database) so
// it can be exercised on its own: `node -e "require('./lib/classicReply')..."`.

'use strict';

// ─── the frame ───────────────────────────────────────────────────────────────
// Same characters as lib/menus.js: U+2501 heavy rules, U+2503 heavy verticals.
const HEAD = (emoji, title) => `╭━━━〔 ${emoji} ${title} 〕━━━╮`;
const SECTION = (emoji, title) => `┣━━━〔 ${emoji} ${title} 〕━━━`;
const BLANK = '┃';
const FOOT = '╰━━━━━━━━━━━━━━━━━━╯';

/** 'PING' → '𝐏𝐈𝐍𝐆'. Mathematical Bold capitals, as the menus use. */
function bold(text) {
  return String(text)
    .toUpperCase()
    .replace(/[A-Z0-9]/g, (c) => {
      const code = c.charCodeAt(0);
      return code >= 65 && code <= 90
        ? String.fromCodePoint(0x1d400 + code - 65)
        : String.fromCodePoint(0x1d7ce + code - 48);
    });
}

/** 19 Dec 2026 · 23:41 EAT — the clock the customers read, not the server's. */
function stamp(date = new Date(), timeZone = 'Africa/Nairobi') {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    // The customers' clock is East Africa Time; a server in another region
    // printing its own zone is the one number in the card that would be wrong.
    const zone = timeZone === 'Africa/Nairobi' ? 'EAT' : timeZone.split('/').pop().replace('_', ' ');
    return `${get('day')} ${get('month')} ${get('year')} · ${get('hour')}:${get('minute')} ${zone}`;
  } catch (e) {
    return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

/**
 * Draw a body of text inside the classic frame.
 *
 * Returns null when the text should NOT be framed — a body that is already a
 * frame (the menus draw their own), or one that carries a code fence the reader
 * has to copy verbatim. The caller then sends the text unchanged.
 */
function frame(body, opts = {}) {
  const raw = String(body == null ? '' : body);
  const text = raw.trim();
  if (!text) return null;

  const botName = String(opts.botName || 'MZAZI XMD');
  const titleName = opts.fancyName || botName;

  if (opts.plain) return null;
  if (text.includes('╭━━━') || text.includes('╰━━')) return null; // already framed
  if (text.includes('```')) return null; // code has to stay copyable
  if (text.length > 3200) return null; // long dumps stay a simple message

  const item = opts.command ? String(opts.command) : '.reply';

  // A catalog entry: the picture is the entry's rendering, so the text below
  // points at it rather than repeating it.
  const out = [HEAD('🗂', `${bold(titleName)} ${bold('CATALOG')}`), BLANK];
  out.push(`┃ 🏷 ${'*'}${bold('ITEM')}:${'*'} ${item}`);
  out.push(`┃ 🖼 ${'*'}${bold('PREVIEW')}:${'*'} see the small picture above`);
  out.push(BLANK);
  out.push(SECTION('📄', bold('DETAILS')));

  for (const line of text.split('\n')) {
    out.push(line.trim() === '' ? BLANK : `┃ ${line}`);
  }

  out.push(BLANK);
  out.push(SECTION('📡', bold('MZAZI TECH INC')));
  out.push(`┃ 🔹 *${bold('BOT')}:* ${bold(titleName)}`);
  if (opts.latency != null && Number.isFinite(Number(opts.latency))) {
    out.push(`┃ 🔹 *${bold('LATENCY')}:* ${Number(opts.latency)} ms`);
  }
  if (opts.uptime) out.push(`┃ 🔹 *${bold('UPTIME')}:* ${opts.uptime}`);
  out.push(`┃ 🔹 *${bold('TIME')}:* ${stamp(new Date(), opts.timeZone)}`);
  out.push(SECTION('🔗', bold('LINKS')));
  out.push('┃ 🔹 🌐 mzazi.shop');
  out.push('┃ 🔹 💬 wa.me/254741388986');
  out.push(FOOT);
  out.push(`© ${new Date().getFullYear()} ${botName}`);

  return out.join('\n');
}

module.exports = { frame, bold, stamp, HEAD, SECTION, FOOT };
