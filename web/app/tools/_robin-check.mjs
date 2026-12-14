import puppeteer from 'puppeteer';
const TK = '0xf947d11a662bc3f43effc3ad2e2fafd69e1e4257';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
/* "Rugged or drained" is a legitimate odds CATEGORY - it describes past tokens, not this one. What
 * must not appear is the old STATUS claim about this token, which rendered as a bare state word in
 * the header and the timeline. So the test is for the claim, not for the word. */
const BAN = [/market cap,\s*rugged/i, /\brugged\b(?!\s*or drained)(?![^.]*past tokens)/i,
  /Fate timeline/i, /no forecast/i, /model update in progress/i,
  /\bUnscored\b/, /hop-1/i, /\bT-\d{1,3}\b/, /ruling \d/i, /What each agent found/i];
let problems = [];
for (const [k, w, h] of [['desktop', 1280, 1400], ['mobile', 380, 1000]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h });
  p.on('pageerror', (e) => problems.push(`${k} pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') problems.push(`${k} console.error: ${m.text()}`); });
  await p.goto(`https://ai.reaktor.fun/#/token/${TK}`, { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 8000));
  const info = await p.evaluate(() => {
    const sec = document.querySelector('.page.on');
    return { text: sec ? sec.innerText : '',
      scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
  });
  for (const re of BAN) {
    const m = info.text.match(re);
    if (m) problems.push(`${k}: "${m[0]}" is on the page — "${info.text.slice(Math.max(0,m.index-60), m.index+70).replace(/\s+/g,' ')}"`);
  }
  if (k === 'mobile' && info.scrollW > info.clientW + 1) problems.push(`${k}: scrolls sideways ${info.scrollW}/${info.clientW}`);
  console.log(`--- ${k} (${info.text.length} chars) ---`);
  if (k === 'desktop') console.log(info.text);
  await p.screenshot({ path: `shots-v3-live/robin-${k}.png` });
  await p.close();
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
