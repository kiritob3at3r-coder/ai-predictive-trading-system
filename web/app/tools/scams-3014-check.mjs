/**
 * OWNER RULING 3.0.14 ITEM 5 — "PROVE IT."
 *
 * "CLANKER must show 'Scam found' (rug, from the bot's alert) with its creator; a token the labeller
 * evaluated and found clean must show 'No scam found'; a token launched in the last minutes must
 * show 'Not analysed yet'. Browser check on desktop and mobile, screenshot."
 *
 * It also reproduces item 4's two defects rather than taking my word that they are fixed:
 *   - the recent list is read off the page and asserted to DESCEND by the time of the scam;
 *   - the stray watchlist text is hunted the way the owner met it — open the Token page, make the
 *     chip tooltip appear by TAP (which is what leaves it stuck, because a touch screen sends no
 *     mouse-out), then navigate to Scams and look for it at the bottom of the page.
 */
import puppeteer from 'puppeteer';
import { mkdirSync } from 'node:fs';

const BASE = process.env.CHECK_BASE || 'https://ai.reaktor.fun';
const SHOTS = 'shots-3014';
mkdirSync(SHOTS, { recursive: true });

/* ruling 3.0's plain-words rule: no internal identifiers, no empty computations, no bot shorthand */
const BAN = [/\bT-\d{1,3}\b/, /\bF-[1-9]\b/, /\bR-\d/, /ruling \d/i, /\bhop-1\b/i, /\bNaN\b/,
  /\bundefined\b/, /\bnull\b/, /\bn\/a\b/i, /\bLP pulled\b/, /as_of_block/, /computed_at/,
  /scam_types/, /\[object/];

const CASES = [
  { addr: '0xbb1b5810773a2439ef8b57cc123dfa3612e407ca', want: 'Scam found',
    also: ['0xa21c…e315', 'danger-alert bot'], label: 'CLANKER, rugged at 00:06' },
  /*
   * A CLEAN TOKEN THAT HAS STOPPED TRADING, chosen deliberately. My first pick was still live, and
   * between two runs of this checker it traded again — so the page moved it from "No scam found" to
   * "Not analysed yet" and the check failed. The page was right both times and the proof token was
   * the problem: under the owner's rule a token that trades after our last check IS unverified
   * again. This one's last trade is hours old, so the answer holds still long enough to be read.
   */
  { addr: '0x244c73b655b56aa4d528356df61068de3cdc4528', want: 'No scam found',
    also: ['after its most recent trade'], label: 'evaluated after its latest trade' },
  { addr: '0xd5cd1e1e4afd3a95d38d09ad2078c8f55f2bd155', want: 'Not analysed yet',
    also: ['we will not call it clean'], label: 'launched in the last minutes' },
];

const problems = [];
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });

/*
 * THE REST SURFACE ALLOWS 60 REQUESTS A MINUTE PER IP (config.limits.restPerMin), and one pass over
 * this page spends most of that: the live state poll, the scam list, and three token checks. Running
 * the second viewport straight after the first spent the rest and the page came back empty with a
 * row of 429s — which my first run reported as console errors, not as "the checker overran the
 * limit". The window is 60 s fixed, so the viewports are separated by one.
 */
const LIMIT_WINDOW_MS = 66000;
let first = true;

for (const [kind, w, h, touch] of [['desktop', 1280, 1400, false], ['mobile', 380, 820, true]]) {
  if (!first) {
    console.log(`\nwaiting ${LIMIT_WINDOW_MS / 1000}s for the request window to reset before ${kind}…`);
    await new Promise((r) => setTimeout(r, LIMIT_WINDOW_MS));
  }
  first = false;
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h, isMobile: touch, hasTouch: touch });
  p.on('pageerror', (e) => problems.push(`${kind} pageerror: ${e.message}`));
  let rateLimited = 0;
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/status of 429/.test(m.text())) { rateLimited++; return; }   // counted and reported below
    problems.push(`${kind} console.error: ${m.text()}`);
  });

  /* ---- item 4: reproduce the stray footer text, by the owner's own route ---------------------- */
  await p.goto(`${BASE}/#/token`, { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 9000));
  /*
   * THE TOOLTIP HAS TO BE OPEN BEFORE LEAVING THE PAGE, OR THIS CHECK PROVES NOTHING.
   *
   * My first attempt used `chip.tap()` on the mobile viewport and reported "PROBLEMS: none" while
   * `tipShown` was false — it had never opened the tooltip, so the empty footer it then observed was
   * no evidence at all. Puppeteer's touch emulation dispatches touch, pointer and click events and
   * does NOT synthesise the `mouseover` a real browser fires on tap, which is the event `showTip`
   * listens for. So the event is dispatched directly: the mechanism under test is "a tooltip that is
   * open when you change page", and how it came to be open is not the part being checked.
   *
   * It is a PROBLEM if the tooltip cannot be opened, rather than a quiet pass.
   */
  const tipBefore = await p.evaluate(() => {
    const chip = document.querySelector('a.tab[data-tip]');
    if (!chip) return { opened: false, why: 'the Token page has no watchlist chip to hover' };
    chip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const t = document.getElementById('tip');
    return {
      opened: !!(t && t.classList.contains('on') && t.innerText.trim()),
      text: t ? t.innerText.trim() : '',
      why: null,
    };
  });
  const tipShown = tipBefore.opened;
  if (!tipShown) {
    problems.push(`${kind}: could not open a watchlist tooltip, so the stray-footer check proves`
      + ` nothing${tipBefore.why ? ' — ' + tipBefore.why : ''}`);
  } else if (!/is (watching|held|buying)|not described this token yet/i.test(tipBefore.text)) {
    problems.push(`${kind}: the tooltip opened but does not carry the watchlist wording the owner`
      + ` saw, so this is not the same text: "${tipBefore.text.slice(0, 70)}"`);
  } else {
    console.log(`${kind}: tooltip opened on the Token page with "${tipBefore.text.replace(/\n/g, ' ').slice(0, 64)}…"`);
  }
  await p.goto(`${BASE}/#/scams`, { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 12000));
  const strayTip = await p.evaluate(() => {
    const t = document.getElementById('tip');
    if (!t) return null;
    const vis = t.classList.contains('on') || getComputedStyle(t).opacity !== '0';
    return { text: t.innerText.trim(), visible: vis };
  });
  if (strayTip && strayTip.text) {
    problems.push(`${kind}: the tooltip still carries text on the Scams page: "${strayTip.text.slice(0, 70)}"`);
  }
  if (strayTip && strayTip.visible && strayTip.text) {
    problems.push(`${kind}: and it is VISIBLE — this is the stray watchlist text in the footer`);
  }
  console.log(`${kind}: after changing page the tooltip carries `
    + `${strayTip ? JSON.stringify(strayTip.text.slice(0, 40)) : 'no element'}`
    + `${tipShown ? ' (it was open when we left, which is the defect)' : ''}`);

  /* ---- item 5: the three verdicts ------------------------------------------------------------ */
  for (const c of CASES) {
    await p.evaluate(() => { const q = document.getElementById('sc2-q'); if (q) q.value = ''; });
    await p.type('#sc2-q', c.addr, { delay: 4 });
    await p.click('#sc2-go');
    /* the live page polls while we wait, and three searches plus two page loads sit right on the
     * 60-a-minute limit, so each one is given room rather than racing the next */
    await new Promise((r) => setTimeout(r, 7000));
    const txt = await p.evaluate(() => (document.getElementById('sc2-found') || {}).innerText || '');
    if (!txt.includes(c.want)) {
      problems.push(`${kind}: ${c.label} does not say "${c.want}" — it says "${txt.slice(0, 110)}"`);
    }
    for (const s of c.also) {
      if (!txt.includes(s)) problems.push(`${kind}: ${c.label} is missing "${s}"`);
    }
    /* the three answers must never appear together */
    const said = ['Scam found', 'No scam found', 'Not analysed yet'].filter((v) => txt.includes(v));
    const extra = said.filter((v) => v !== c.want && !(c.want === 'Scam found' && v === 'No scam found' ? false : false));
    if (said.length > 1 && !(said.length === 2 && c.want === 'Scam found' && said.includes('No scam found')))
      problems.push(`${kind}: ${c.label} shows more than one verdict: ${said.join(' + ')}`);
    else if (extra.length && said.length > 1) problems.push(`${kind}: ${c.label} also shows ${extra.join(', ')}`);
    if (kind === 'desktop') {
      console.log(`\n── ${c.label}\n` + txt.split('\n').slice(0, 22).map((l) => '   ' + l).join('\n'));
      await p.screenshot({ path: `${SHOTS}/verdict-${c.want.split(' ')[0].toLowerCase()}-${kind}.png` });
    }
  }

  /* ---- item 4: the recent list must descend by the time of the scam -------------------------- */
  const times = await p.evaluate(() => {
    const tbl = [...document.querySelectorAll('#sc2-recent table tbody tr')];
    return tbl.map((tr) => (tr.children[3] || {}).innerText || '').filter(Boolean);
  });
  const parsed = times.map((t) => Date.parse(t.replace(' UTC', 'Z').replace(' ', 'T')));
  for (let i = 1; i < parsed.length; i++) {
    if (Number.isFinite(parsed[i]) && Number.isFinite(parsed[i - 1]) && parsed[i] > parsed[i - 1]) {
      problems.push(`${kind}: the recent list is not newest-first: row ${i + 1} (${times[i]}) is newer than row ${i} (${times[i - 1]})`);
      break;
    }
  }
  console.log(`\n${kind}: recent list rows ${times.length}, newest ${times[0] || '—'}, oldest ${times[times.length - 1] || '—'}`);

  /* ---- plain words, and no sideways scroll -------------------------------------------------- */
  const info = await p.evaluate(() => ({
    text: (document.querySelector('.page.on') || {}).innerText || '',
    scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
  }));
  for (const re of BAN) {
    const m = info.text.match(re);
    if (m) problems.push(`${kind}: "${m[0]}" is on the page`);
  }
  if (info.scrollW > info.clientW + 1) problems.push(`${kind}: scrolls sideways ${info.scrollW}/${info.clientW}`);

  if (rateLimited) {
    problems.push(`${kind}: the checker overran the 60-a-minute request limit (${rateLimited} replies`
      + ' were 429), so what it read may be incomplete — this is the checker, not the page');
  }
  await p.screenshot({ path: `${SHOTS}/scams-${kind}.png`, fullPage: kind === 'desktop' });
  await p.close();
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
process.exit(problems.length ? 1 : 0);
