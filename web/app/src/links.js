// Outbound links. Every URL comes from CONFIG.LINKS; nothing here is hardcoded.
import { CONFIG } from './config.js';

const fill = (tpl, key, value) => tpl.replace('{' + key + '}', encodeURIComponent(value));
const isAddr = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHash = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);

export const short = (a, head = 6, tail = 4) =>
  (typeof a === 'string' && a.length > head + tail + 1) ? a.slice(0, head) + '…' + a.slice(-tail) : (a || '');

// url(kind, value) -> string | null.  kind: token | address | tx | gmgnToken | gmgnAddress
export function url(kind, value) {
  const L = CONFIG.LINKS;
  if (kind === 'token' || kind === 'address') {
    if (!L.explorer.enabled || !isAddr(value)) return null;
    return fill(L.explorer[kind], 'addr', value);
  }
  if (kind === 'tx') {
    if (!L.explorer.enabled || !isHash(value)) return null;
    return fill(L.explorer.tx, 'hash', value);
  }
  if (kind === 'gmgnToken') {
    if (!L.gmgn.enabled || !isAddr(value)) return null;
    return fill(L.gmgn.token, 'addr', value);
  }
  if (kind === 'gmgnAddress') {
    if (!L.gmgn.addressEnabled || !isAddr(value)) return null;
    return fill(L.gmgn.address, 'addr', value);
  }
  return null;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Wrap already-escaped inner HTML in a link when the template is available and
// the value is real. Falls back to the plain text, so a hidden link never
// leaves a hole in the page.
export function a(kind, value, innerHtml, title) {
  const href = url(kind, value);
  if (!href) return innerHtml;
  return '<a class="lk" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer"'
    + (title ? ' title="' + esc(title) + '"' : '') + '>' + innerHtml + '</a>';
}

// The short form of an address/hash, linked.
export const addrLink = (value, kind = 'address') => a(kind, value, esc(short(value)), 'Open on ' + CONFIG.LINKS.explorer.name);
export const txLink = (value, text) => a('tx', value, esc(text || short(value, 8, 6)), 'Open the transaction on ' + CONFIG.LINKS.explorer.name);

// Token identity: explorer first, GMGN second when it is enabled.
export function tokenLinks(address) {
  const out = [];
  const e = url('token', address); if (e) out.push({ href: e, label: CONFIG.LINKS.explorer.name });
  const g = url('gmgnToken', address); if (g) out.push({ href: g, label: CONFIG.LINKS.gmgn.name });
  return out;
}
export function tokenLinksHtml(address, sep = ' ') {
  return tokenLinks(address).map((l) =>
    '<a class="lk" href="' + esc(l.href) + '" target="_blank" rel="noopener noreferrer">' + esc(l.label) + '</a>').join(sep);
}
