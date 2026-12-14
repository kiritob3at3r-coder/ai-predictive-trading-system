/**
 * RULING 3.0 SECTION 1.4 — ONE OWNER GATE FOR THE WHOLE SITE.
 *
 * "Owner-only controls (verdict buttons, review samples, factory decisions) are hidden unless
 * unlocked with the owner secret. A test user never sees them."
 *
 * Two pages used to carry their own password box, their own `st.secret` and their own lock-state
 * label, which meant a test user saw two "unlock owner controls" boxes and the same code existed
 * twice. There is now one holder, here, and the pages ask it.
 *
 * WHERE THE DOOR IS. The ruling says the controls are hidden until unlocked; it does not say where
 * the unlock itself lives, and a visible unlock box IS something a test user sees. So the form is
 * on its own address, `#/owner`, which nothing links to. A reader who never types it sees no owner
 * control anywhere on the site. This is a judgement call and is flagged to the owner; moving the
 * door is a one-line change.
 *
 * The secret is held in sessionStorage: it survives the page reloads the owner does while working,
 * and dies with the tab. It is never written to localStorage, never put in a URL, and never sent
 * anywhere but this server's own API as the `x-owner-secret` header.
 */
import { feedbackHtml, loadFeedback } from './feedback.js';

const KEY = 'apts.owner.secret';

let listeners = [];

export function ownerSecret() {
  try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; }
}
export function isUnlocked() { return !!ownerSecret(); }

export function setOwnerSecret(v) {
  try {
    if (v) sessionStorage.setItem(KEY, v);
    else sessionStorage.removeItem(KEY);
  } catch { /* a browser with storage disabled simply cannot unlock; it must not throw */ }
  listeners.forEach((fn) => { try { fn(); } catch { /* one page's re-render must not stop another's */ } });
}

/** Pages register a re-render so the controls appear the moment the secret is entered. */
export function onOwnerChange(fn) { if (typeof fn === 'function') listeners.push(fn); }

/** The CSS gate: one attribute on the root element decides whether .owner-only is drawn. */
export function stampOwnerAttr() {
  document.documentElement.setAttribute('data-owner', isUnlocked() ? '1' : '0');
}
stampOwnerAttr();
onOwnerChange(stampOwnerAttr);

/** The headers for an owner-authenticated POST. Empty when locked, so a locked page cannot write. */
export function ownerHeaders(extra) {
  const h = Object.assign({ 'content-type': 'application/json' }, extra || {});
  const s = ownerSecret();
  if (s) h['x-owner-secret'] = s;
  return h;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function renderOwner() {
  const el = document.getElementById('p-owner');
  if (!el) return;
  const on = isUnlocked();
  el.innerHTML = '<h1>Owner controls</h1>'
    + '<p class="lead">' + (on
      ? 'Owner controls are unlocked for this browser tab. The verdict buttons, the review samples and the launchpad decisions are visible on their own pages.'
      : 'Enter the owner secret to show the verdict buttons, the review samples and the launchpad decisions. Nothing is stored beyond this browser tab.') + '</p>'
    + '<div class="lp-owner">'
    + '<input id="ow-secret" type="password" placeholder="owner secret" size="26" autocomplete="off">'
    + '<button id="ow-unlock">' + (on ? 'replace the secret' : 'unlock') + '</button>'
    + (on ? '<button id="ow-lock">lock again</button>' : '')
    + '<span id="ow-state" class="muted">' + (on ? 'unlocked for this tab' : '') + '</span>'
    + '</div>'
    + '<p class="muted" style="margin-top:12px">The secret is checked by the server on every write.'
    + ' Unlocking here only decides what this browser draws; it grants nothing on its own.</p>'
    /* RULING 3.0 SECTION 7.1: the owner sees all feedback on an unlockable page, and this is it. */
    + (on ? feedbackHtml() : '');
  if (on && typeof loadFeedback === 'function') loadFeedback(() => renderOwner());

  const f = document.getElementById('ow-secret');
  document.getElementById('ow-unlock').onclick = () => {
    const v = (f.value || '').trim();
    f.value = '';
    if (v) setOwnerSecret(v);
    renderOwner();
  };
  if (f) f.onkeydown = (e) => { if (e.key === 'Enter') document.getElementById('ow-unlock').click(); };
  const lk = document.getElementById('ow-lock');
  if (lk) lk.onclick = () => { setOwnerSecret(''); renderOwner(); };
}
