import puppeteer from 'puppeteer';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const BAN = [/council/i, /rulebook/i, /Does 70% mean 70%/i, /Live race/i, /Is it getting better/i, /\bNaN\b/, /\bundefined\b/];
let problems = [];
for (const [k, w, h] of [['desktop', 1280, 1200], ['mobile', 380, 900]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h });
  p.on('pageerror', (e) => problems.push(`${k} pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') problems.push(`${k} console.error: ${m.text()}`); });
  await p.goto('https://ai.reaktor.fun/#/accuracy', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 5000));
  const info = await p.evaluate(() => ({
    text: (document.querySelector('.page.on') || {}).innerText || '',
    scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
  }));
  for (const re of BAN) { const m = info.text.match(re); if (m) problems.push(`${k}: "${m[0]}" is on the page`); }
  if (k === 'mobile' && info.scrollW > info.clientW + 1) problems.push(`${k}: scrolls sideways ${info.scrollW}/${info.clientW}`);
  if (k === 'desktop') console.log(info.text.slice(0, 1800));
  await p.screenshot({ path: `shots-v3-live/accuracy-${k}.png`, fullPage: k === 'desktop' });
  await p.close();
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
