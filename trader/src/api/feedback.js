'use strict';
/**
 * RULING 3.0 SECTION 7.1 — A FEEDBACK BUTTON ON EVERY PAGE.
 *
 * "a short text box saved with the page, the token shown (if any), and the time; the owner sees all
 * feedback on an unlockable page."
 *
 * WHAT THIS ACCEPTS, AND WHAT IT REFUSES. A test user is not authenticated, so this is the one
 * endpoint on the site that takes writes from anyone. It therefore:
 *
 *   - stores the message, the page, the token on screen and the time, and NOTHING ELSE. No IP, no
 *     fingerprint, no user agent: the ruling asks for feedback, not for surveillance of the person
 *     giving it.
 *   - caps the message at 2,000 characters and refuses longer, rather than truncating silently -
 *     a reader who writes a long report should be told it did not fit, not have it cut.
 *   - caps the page and token fields to known shapes, so the record cannot be used to store
 *     arbitrary content under another name.
 *   - rate-limits per minute, because an unauthenticated write with no limit is a way to fill a
 *     disk.
 *
 * READING it requires the owner secret, like every other owner surface (1.4).
 */
const { col } = require('../db/apts');

const MAX_CHARS = 2000;
const PAGE_OK = /^[a-z][a-z0-9_-]{0,31}$/;
const ADDR_OK = /^0x[0-9a-fA-F]{40}$/;
const WINDOW_MS = 60000;
const MAX_PER_WINDOW = 12;
let windowStart = 0, windowCount = 0;

async function submit({ message, page, token } = {}) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return { ok: false, why: 'there is nothing in the box to send' };
  if (text.length > MAX_CHARS) {
    return { ok: false,
      why: `that is ${text.length.toLocaleString('en-US')} characters and the box holds ${MAX_CHARS.toLocaleString('en-US')}. `
        + 'Nothing was sent, and nothing was cut: send it in two parts rather than losing half of it.' };
  }
  const now = Date.now();
  if (now - windowStart > WINDOW_MS) { windowStart = now; windowCount = 0; }
  if (++windowCount > MAX_PER_WINDOW) {
    return { ok: false, why: 'a lot of feedback has arrived in the last minute. Try again shortly.' };
  }

  const doc = {
    message: text,
    page: typeof page === 'string' && PAGE_OK.test(page) ? page : null,
    token: typeof token === 'string' && ADDR_OK.test(token) ? token.toLowerCase() : null,
    at: new Date(),
    read: false,
  };
  try {
    const F = await col('feedback_v1');
    await F.insertOne(doc);
    await F.createIndex({ at: -1 });
  } catch (e) {
    return { ok: false, why: 'we could not save that just now. Nothing was lost on your side - the '
      + 'text is still in the box.' };
  }
  return { ok: true, thanks: 'Thank you. It is saved with the page you were on and the time.' };
}

/** owner-only (1.4): everything, newest first */
async function list({ limit } = {}) {
  const F = await col('feedback_v1');
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = await F.find({}, { projection: { message: 1, page: 1, token: 1, at: 1, read: 1 } })
    .sort({ at: -1 }).limit(n).toArray();
  const total = await F.estimatedDocumentCount();
  return {
    total, shown: rows.length,
    items: rows.map((r) => ({
      id: String(r._id), message: r.message, page: r.page, token: r.token, at: r.at, read: r.read === true,
    })),
    note: 'Stored with the page, the token on screen and the time, and nothing else. No address, no '
      + 'browser, no identifier of the person who sent it.',
  };
}

module.exports = { submit, list, MAX_CHARS };
