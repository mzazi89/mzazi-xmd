// ─────────────────────────────────────────────────────────────────────────────
// NATIVE INTERACTIVE BUTTONS (buttonReply format)
//
// Sends WhatsApp interactive buttons directly via the baileys protobuf —
// the format that renders on regular (consumer) WhatsApp accounts. Falls
// back to a plain text message if the send fails so commands never break.
//
// Every button message also carries a photo (see lib/replyImage.js), because this
// is the path nearly every command reply takes: mzazireply hands its text here.
// Attaching the picture at this one point is what makes "every command that has a
// button also has a picture" true without touching a single command body.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { proto, generateWAMessageFromContent, prepareWAMessageMedia } = require('mzazibaileys');
const { replyImageFor, numberFromJid } = require('./replyImage');

function randomMessageId() {
  return `3EB0${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Send an interactive button message.
 * @param sock  the WhatsApp socket (WA.activeSessions.get(number))
 * @param jid   the chat id (sender / group)
 * @param opts  { text, footer, buttons: [{ id, text }], image? }
 */
async function sendButtonMessage(sock, jid, opts = {}) {
  const { text = '', footer = '© Bot', buttons = [], skipImage = false } = opts;

  // An image the caller chose always wins; a caller with none gets the bot's own.
  // Guarded, because a missing picture must never be the reason a reply fails:
  // on any failure this stays null and the message goes out as it always did.
  let image = skipImage ? null : opts.image || null;
  if (!image && !skipImage && buttons.length) {
    try {
      image = await replyImageFor({ botPhoneNum: numberFromJid(sock && sock.user && sock.user.id) });
    } catch (e) {
      image = null;
    }
  }

  const content = {
    interactiveMessage: {
      header: { hasMediaAttachment: false },
      body: { text: String(text) },
      footer: { text: String(footer) },
      // Forwarded as this bot's channel — the same identity case.js uses in
      // mzazireply. This is the path nearly every reply actually takes, because
      // mzazireply sends through here whenever it has buttons. Keep the two in
      // step: channel-branded plain replies next to generic-forwarded buttons
      // looks broken. serverMessageId is omitted on purpose (it names one post
      // in one channel).
      contextInfo: {
        forwardingScore: 2,
        isForwarded: true,
        forwardedNewsletterMessageInfo: {
          newsletterJid: '120363430368431358@newsletter',
          newsletterName: '▄︻̷̿┻̿═━一𝐐𝐔𝐀𝐑𝐓𝐙⃠༊𝐗𝐃⃠',
        },
      },
      buttons: buttons.map((b, i) => ({
        buttonId: String(b.id || `btn_${i}`),
        buttonText: { displayText: String(b.text || 'Menu') },
        type: 1,
      })),
    },
  };

  // Optional header image
  if (image) {
    try {
      const media = await prepareWAMessageMedia({ image }, { upload: sock.waUploadToServer });
      content.interactiveMessage.header = {
        hasMediaAttachment: true,
        imageMessage: media.imageMessage,
      };
    } catch (e) {
      // Header upload failed — send the image as a separate media message
      // first, then the buttons, so the picture still reaches the user.
      console.error('[buttons] image prep failed:', e.message);
      content.interactiveMessage.header = { hasMediaAttachment: false };
      try {
        const imgPayload = Buffer.isBuffer(image)
          ? image
          : image && image.url ? { url: image.url } : image;
        await sock.sendMessage(jid, { image: imgPayload, caption: String(text) });
        // avoid duplicating the text in the follow-up buttons message
        content.interactiveMessage.body.text = '';
      } catch (e2) {
        console.error('[buttons] image fallback also failed:', e2.message);
      }
    }
  }

  try {
    const msg = proto.Message.fromObject(content);
    const keyMsg = generateWAMessageFromContent(jid, { conversation: '' }, {});
    await sock.relayMessage(jid, msg, { messageId: keyMsg.key.id });
    console.log(`✅ [buttons] interactive message sent to ${jid} (${buttons.length} buttons)`);
    return true;
  } catch (e) {
    console.error(`❌ [buttons] send failed: ${e.message}`);
    // Fallback: plain text so the command still answers
    try {
      await sock.sendMessage(jid, { text: `${text}\n\n${footer}` });
      console.log(`[buttons] fallback text sent to ${jid}`);
      return false;
    } catch (e2) {
      console.error(`[buttons] fallback also failed: ${e2.message}`);
      throw e2;
    }
  }
}

module.exports = { sendButtonMessage, randomMessageId };
