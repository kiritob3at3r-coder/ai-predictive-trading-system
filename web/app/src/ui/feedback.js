/**
 * RULING 3.0 SECTION 7.1 — THE FEEDBACK BUTTON, ON EVERY PAGE.
 *
 * A short box, saved with the page you were on, the token on screen if there is one, and the time.
 *
 * IT IS ONE ELEMENT OUTSIDE THE PAGES, not one per page. Every page here re-renders on a tick, and
 * a button that lives inside a page would be replaced mid-sentence - the same mistake that made the
 * Scams search answer about an empty string. This sits beside the pages and survives every render.
 *
 * WHAT IT SENDS is the message, the page and the token. Nothing else: the ruling asks for feedback,
 * not for a record of who gave it. A refusal from the server is shown verbatim, because "it did not
 * send" with no reason is the kind of thing this box exists to collect complaints about.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let open = false, sending = false, msg = '', note = null;

function currentPage() {
  const p = (location.hash.replace('#/', '') || 'live').split('/')[0];
  return /^[a-z][a-z0-9_-]{0,31}$/.test(p) ? p : null;
}
function currentToken() {
  const m = /#\/token\/(0x[0-9a-fA-F]{40})/.exec(location.hash);
  return m ? m[1].toLowerCase() : null;
}

async function send() {
  if (sending) return;
  const text = (document.getElementById('fb-text') || {}).value || '';
  if (!text.trim()) { note = { ok: false, why: 'there is nothing in the box to send' }; paint(); return; }
  sending = true; note = null; paint();
  try {
    const r = await fetch('/api/feedback', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: text, page: currentPage(), token: currentToken() }),
    });
    const j = await r.json().catch(() => ({ ok: false, why: 'the server answered something unreadable' }));
    note = j;
    if (j.ok) { msg = ''; const t = document.getElementById('fb-text'); if (t) t.value = ''; }
  } catch {
    note = { ok: false, why: 'it could not be sent. Your text is still in the box.' };
  } finally { sending = false; paint(); }
}

function paint() {
  const host = document.getElementById('fbHost');
  if (!host) return;
  if (!open) {
    host.innerHTML = '<button type="button" id="fb-open" class="fbbtn" aria-expanded="false">Feedback</button>';
    document.getElementById('fb-open').onclick = () => { open = true; note = null; paint(); };
    return;
  }
  host.innerHTML = '<div class="fbpanel" role="dialog" aria-label="Send feedback">'
    + '<div class="fbhead"><b>Tell us what is wrong, or what is missing</b>'
    + '<button type="button" id="fb-close" aria-label="Close">×</button></div>'
    + '<textarea id="fb-text" rows="5" placeholder="What were you trying to do, and what happened?"'
    + ' maxlength="2000">' + esc(msg) + '</textarea>'
    + '<p class="fbmeta">Saved with this page'
    + (currentToken() ? ' and the token you are looking at' : '')
    + ' and the time. Nothing about you is stored.</p>'
    + (note
      ? '<p class="' + (note.ok ? 'fbok' : 'warn') + '">' + esc(note.ok ? note.thanks : note.why) + '</p>'
      : '')
    + '<button type="button" id="fb-send" class="btn"' + (sending ? ' disabled' : '') + '>'
    + (sending ? 'sending…' : 'Send it') + '</button></div>';
  document.getElementById('fb-close').onclick = () => { open = false; paint(); };
  document.getElementById('fb-send').onclick = send;
  const t = document.getElementById('fb-text');
  t.oninput = (e) => { msg = e.target.value; };
  t.focus();
}

export function mountFeedback() { paint(); }

/* ---- the owner's view of it (7.1, behind the one gate of 1.4) ---------------- */
import { isUnlocked, ownerHeaders } from './owner.js';

let FB = null, fbLoading = false;

export async function loadFeedback(onDone) {
  if (fbLoading || !isUnlocked()) return;
  fbLoading = true;
  try {
    const r = await fetch('/api/feedback?limit=200', { headers: ownerHeaders() });
    FB = r.ok ? await r.json() : { error: r.status === 401 ? 'the owner secret was rejected' : `the server answered ${r.status}` };
  } catch { FB = { error: 'the feedback could not be read' }; }
  finally { fbLoading = false; if (typeof onDone === 'function') onDone(); }
}

export function feedbackHtml() {
  if (!isUnlocked()) return '';
  if (FB === null) return '<div class="panel" style="margin-top:18px"><h2>Feedback</h2>'
    + '<p class="muted">reading the feedback…</p></div>';
  if (FB.error) return '<div class="panel" style="margin-top:18px"><h2>Feedback</h2>'
    + '<p class="warn">' + esc(FB.error) + '</p></div>';
  let h = '<div class="panel" style="margin-top:18px"><h2>Feedback from readers</h2>'
    + '<p class="sub">' + esc(FB.note || '') + ' ' + (FB.total || 0) + ' in total.</p>';
  if (!(FB.items || []).length) return h + '<p class="muted">Nobody has sent any yet.</p></div>';
  h += '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>when</th><th>page</th><th>token</th>'
    + '<th>what they said</th></tr></thead><tbody>';
  for (const i of FB.items) {
    h += '<tr><td class="muted">' + esc(String(i.at).slice(0, 16).replace('T', ' ')) + '</td>'
      + '<td>' + esc(i.page || '—') + '</td>'
      + '<td class="mono">' + (i.token ? esc(i.token.slice(0, 6) + '…' + i.token.slice(-4)) : '—') + '</td>'
      + '<td>' + esc(i.message) + '</td></tr>';
  }
  return h + '</tbody></table></div></div>';
}
