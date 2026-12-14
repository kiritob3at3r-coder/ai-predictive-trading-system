import puppeteer from 'puppeteer';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const BAN = [/\bcensus\b/i, /owner verdict/i, /\bT-\d{1,3}\b/, /ruling \d/i, /\bNaN\b/, /\bundefined\b/, /\bn\/a\b/i];
let problems = [];
for (const [k, w, h] of [['desktop', 1280, 1400], ['mobile', 380, 1000]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h });
  p.on('pageerror', (e) => problems.push(`${k} pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') problems.push(`${k} console.error: ${m.text()}`); });
  await p.goto('https://ai.reaktor.fun/#/scams', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 14000));
  // 4.1: the search box must answer
  if (k === 'desktop') {
    await p.type('#sc2-q', '0xf947d11a662bc3f43effc3ad2e2fafd69e1e4257');
    await p.click('#sc2-go');
    await new Promise((r) => setTimeout(r, 6000));
  }
  const info = await p.evaluate(() => ({
    text: (document.querySelector('.page.on') || {}).innerText || '',
    scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
  }));
  for (const re of BAN) { const m = info.text.match(re); if (m) problems.push(`${k}: "${m[0]}" is on the page`); }
  if (k === 'mobile' && info.scrollW > info.clientW + 1) problems.push(`${k}: scrolls sideways ${info.scrollW}/${info.clientW}`);
  if (k === 'desktop') console.log(info.text.slice(0, 2200));
  await p.screenshot({ path: `shots-v3-live/scams-${k}.png`, fullPage: k === 'desktop' });
  await p.close();
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
