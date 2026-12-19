// MZAZI XMD — event-invite replies (the catalog card).
//
// A reply can go out as a WhatsApp "event invite" message: a small card with a
// Title, a thumbnail picture and the entry text as its caption. It renders like
// a catalogue item and opens in place — no download prompt.
//
// mzazibaileys 2.2.2/2.2.3 ships a WAProto that predates WhatsApp's
// EventInviteMessage (field 122 on Message), so `relayMessage` would silently
// drop the field. This module supplies the missing field:
//   • encodeEventInvite() writes the submessage by hand (protobuf wire format),
//   • patchMessageEncode() appends it to every proto.Message.encode call,
// so the rest of the library keeps working unchanged.
//
// Wire layout (field numbers from the upstream proto):
//   1 contextInfo (skipped — cards are not forwarded)
//   2 eventId            3 eventTitle       4 jpegThumbnail
//   5 startTime          6 caption          7 isCanceled
//   8 endTime            9 callLink        10 coverImageHandle
//  11 locationName      12 lastUpdatedTsUsec  13 status

'use strict';

// ─── protobuf wire helpers ───────────────────────────────────────────────────
function varint(value) {
  let v = BigInt(value);
  const out = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
}

function tag(field, wireType) {
  return varint((BigInt(field) << 3n) | BigInt(wireType));
}

function str(field, value) {
  if (value == null || value === '') return Buffer.alloc(0);
  const bytes = Buffer.from(String(value), 'utf8');
  return Buffer.concat([tag(field, 2), varint(bytes.length), bytes]);
}

function bytesField(field, value) {
  if (!value || !value.length) return Buffer.alloc(0);
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
}

function varintField(field, value) {
  if (value == null) return Buffer.alloc(0);
  return Buffer.concat([tag(field, 0), varint(value)]);
}

/**
 * Encode the EventInviteMessage submessage.
 * Returns a Buffer (may be empty when nothing usable was supplied).
 */
function encodeEventInvite(invite = {}) {
  const now = Date.now();
  const parts = [
    str(2, invite.eventId),
    str(3, invite.eventTitle),
    bytesField(4, invite.jpegThumbnail),
    varintField(5, invite.startTime != null ? invite.startTime : Math.floor(now / 1000) + 3600),
    str(6, invite.caption),
    varintField(7, invite.isCanceled ? 1 : 0),
    varintField(8, invite.endTime != null ? invite.endTime : Math.floor(now / 1000) + 7200),
    str(9, invite.callLink),
    str(10, invite.coverImageHandle),
    str(11, invite.locationName),
    varintField(12, invite.lastUpdatedTsUsec != null ? invite.lastUpdatedTsUsec : now * 1000),
    varintField(13, invite.status != null ? invite.status : 1),
  ].filter((b) => b.length > 0);
  return Buffer.concat(parts);
}

/**
 * Teach the loaded Baileys proto to carry Message.eventInviteMessage (field 122).
 * Idempotent; returns true when the patch is in place.
 */
function patchMessageEncode(baileys) {
  const proto = (baileys && baileys.proto) || (baileys && baileys.default && baileys.default.proto);
  if (!proto || !proto.Message || typeof proto.Message.encode !== 'function') return false;
  if (proto.Message.__mzaziEventInvitePatched) return true;

  const original = proto.Message.encode;
  proto.Message.encode = function encode(message, writer, recursion) {
    const w = original.call(this, message, writer, recursion);
    if (message && message.eventInviteMessage) {
      const payload = encodeEventInvite(message.eventInviteMessage);
      if (payload.length) {
        // Writer.bytes writes the length prefix for us (field 122, wire type 2).
        w.uint32(978).bytes(payload);
      }
    }
    return w;
  };
  proto.Message.__mzaziEventInvitePatched = true;
  return true;
}

/** Build the relayMessage payload for one reply. */
function eventInviteMessage({ title, caption, thumbnail, startInSec = 3600, durationSec = 3600 }) {
  const crypto = require('crypto');
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    eventInviteMessage: {
      eventId: crypto.randomUUID(),
      eventTitle: String(title || 'MZAZI XMD'),
      jpegThumbnail: thumbnail || undefined,
      caption: String(caption || ''),
      startTime: nowSec + startInSec,
      endTime: nowSec + startInSec + durationSec,
      isCanceled: false,
      lastUpdatedTsUsec: Date.now() * 1000,
      status: 1,
    },
  };
}

module.exports = { encodeEventInvite, patchMessageEncode, eventInviteMessage };
