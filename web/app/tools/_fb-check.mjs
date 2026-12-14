import puppeteer from 'puppeteer';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let problems = [];
for (const [k, w, h] of [['desktop', 1280, 900], ['mobile', 380, 820]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h });
  p.on('pageerror', (e) => problems.push(`${k} pageerror: ${e.message}`));
  await p.goto('https://ai.reaktor.fun/#/live', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 5000));
  const hasBtn = await p.$('#fb-open');
  if (!hasBtn) { problems.push(`${k}: no feedback button on the Live page`); await p.close(); continue; }
  await p.click('#fb-open');
  await new Promise((r) => setTimeout(r, 600));
  const panel = await p.evaluate(() => {
    const el = document.querySelector('.fbpanel');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { text: el.innerText.slice(0, 200), left: Math.round(r.left), right: Math.round(r.right),
      viewport: document.documentElement.clientWidth };
  });
  if (!panel) problems.push(`${k}: the panel did not open`);
  else {
    if (panel.right > panel.viewport + 1 || panel.left < -1) problems.push(`${k}: the panel is off screen (${panel.left}..${panel.right} in ${panel.viewport})`);
    if (k === 'desktop') console.log('panel text:\n' + panel.text);
  }
  const sw = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  if (k === 'mobile' && sw[0] > sw[1] + 1) problems.push(`${k}: page scrolls sideways with the panel open ${sw[0]}/${sw[1]}`);
  await p.screenshot({ path: `shots-v3-live/feedback-${k}.png` });
  await p.close();
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
