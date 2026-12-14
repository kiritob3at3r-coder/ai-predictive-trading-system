import puppeteer from 'puppeteer';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const p = await b.newPage();
await p.setViewport({ width: 380, height: 1000 });
await p.goto('https://ai.reaktor.fun/#/token/0xf947d11a662bc3f43effc3ad2e2fafd69e1e4257', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 8000));
const out = await p.evaluate(() => {
  const w = document.documentElement.clientWidth;
  const bad = [];
  const inScroller = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === 'auto' || ov === 'scroll' || ov === 'hidden') return true;
    }
    return false;
  };
  document.querySelectorAll('.page.on *, header.top, header.top *, .rbanner').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.right > w + 1 && r.right < w + 40 && !inScroller(el)) {
      bad.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 40),
        w: Math.round(r.width), right: Math.round(r.right), txt: (el.innerText || '').slice(0, 40) });
    }
  });
  const chain = [];
  for (const sel of ['html', 'body', '.app', 'main', '.page.on', '#ttape', '.grid2e', '.grid2']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    chain.push({ sel, w: Math.round(r.width), right: Math.round(r.right), scrollW: el.scrollWidth,
      padL: cs.paddingLeft, padR: cs.paddingRight, overflowX: cs.overflowX });
  }
  return { w, chain, bad: bad.slice(0, 4) };
});
console.log(JSON.stringify(out, null, 2));
await b.close();
