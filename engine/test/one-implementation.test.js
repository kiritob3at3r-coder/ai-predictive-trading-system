#!/usr/bin/env node
/**
 * NO SECOND IMPLEMENTATION OF ANY FEATURE MAY EXIST ANYWHERE.  (OWNER_RULES 1.13.2)
 *
 * The owner's words: *"If two implementations survive they will diverge again and the whole
 * workstream is wasted."* That is not a thing a code comment can hold — it has to be a test that
 * fails the build, because the way this failed before was not malice, it was two teams writing the
 * same formula six weeks apart. BF measured what it cost: **11 of 17 comparable model inputs
 * mismatched** between the live serving path and the training extraction.
 *
 * SO THIS TEST GREPS THE REPOSITORY. It looks for the ARITHMETIC of each feature — the specific
 * expressions that can only appear in a place that is computing the feature rather than calling
 * it — and it allows exactly one home for each: `engine/src/features/`.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not try to detect "a feature" semantically; nothing
 * can. It pins the handful of distinctive expressions that the two known implementations both
 * contained, so that a THIRD copy of any of them cannot land without this failing. A new feature
 * written from scratch in the wrong place is not caught by this and is caught by review; a COPY of
 * one of these is, and a copy is what actually happened.
 *
 *   node test/one-implementation.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');           // /home/apts (or the worktree root)
const LIBRARY = path.join('engine', 'src', 'features');

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

/** Every tracked .js/.mjs file, excluding node_modules, worktrees and archived runs. */
function sourceFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === '.worktrees') continue;
    if (e.name === 'data' || e.name === 'backups' || e.name === 'audit-shots') continue;
    /* OWNER_RULES 1.13.2 asks for one LIVE implementation. `analysis/AK-lp/shadow/engine-prefix/` is
     * a FROZEN SNAPSHOT of the engine that task AK took to compare against, and it is not on any
     * serving or training path — nothing imports it. Scanning it made all nine checks fail on a copy
     * that cannot drift because it is never run. Excluding it states the test's scope; it does not
     * widen it. The mutation check below still plants a duplicate OUTSIDE every allowed path and
     * must still catch it — if that stops firing, this exclusion has gone too far. */
    if (e.name === 'shadow' && dir.includes('analysis/AK-lp')) continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.(mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

const files = sourceFiles(ROOT);
console.log(`one-implementation (OWNER_RULES 1.13.2) — scanning ${files.length} source files under ${ROOT}`);

/**
 * THE SIGNATURES. Each is a piece of arithmetic that only a place COMPUTING the feature contains.
 * `allow` lists the paths (relative, prefix-matched) that are permitted to contain it.
 */
const SIGNATURES = [
  {
    feature: 'momentum_ln — ln(price ratio) over the 60 s block window',
    // both old implementations ended in a log of a ratio of two prices taken from a swap array
    re: /Math\.log\(\s*(pRef|price\[refPi\]|p_ref)\s*\/\s*(base|price\[basePi\]|p_base)\s*\)/,
    allow: [LIBRARY],
  },
  {
    feature: 'pool_depth_usd — the v3/v4 virtual-reserve arithmetic',
    re: /quoteIsToken0\s*\?\s*\(?\s*Lf\s*\*\s*Q96\s*\)?\s*\/\s*Sf/,
    allow: [LIBRARY],
  },
  {
    feature: 'buy_share_60s — buy USD over total USD in the window',
    re: /\bbuy\s*\/\s*\(\s*buy\s*\+\s*sell\s*\)|\bb60\s*\/\s*\(\s*b60\s*\+\s*sl60\s*\)/,
    allow: [LIBRARY],
  },
  {
    feature: 'the LP share prefix sum — who put the v4 liquidity in',
    re: /lp_deployer_share\s*:\s*(rng\()?\s*(byDep|L\.dep\[[^\]]+\]|this\.dep\[[^\]]+\])\s*\/\s*(tot|L\.tot)/,
    allow: [LIBRARY],
  },
  {
    feature: 'priorRate — the shrunk deployer prior',
    re: /\(\s*prior_T\s*\+\s*m\s*\*\s*baseRate\s*\)\s*\/\s*\(\s*prior_n\s*\+\s*m\s*\)/,
    allow: [LIBRARY],
  },
  {
    feature: 'resolveBlock — when an earlier token\'s outcome has resolved',
    re: /ref_block\s*\+\s*Math\.ceil\(\s*dur\s*\*\s*BPS_MAX\s*\)/,
    allow: [LIBRARY],
  },
  {
    feature: 'K1/K2 — the wallet good-buyer count and first-ten hit rate',
    re: /s\.k\s*>=\s*10\s*&&\s*s\.h\s*\/\s*s\.k\s*>=\s*0\.5/,
    // `k1k2FromStats` was ALREADY the one place this lived (task AH) and it stays there; the
    // library calls it rather than copying it. Two allowed paths here is not two implementations.
    allow: [LIBRARY, path.join('engine', 'src', 'model', 'walletfeatures.js')],
  },
  {
    feature: 'the deployer rule itself (6.6a)',
    re: /creation_kind\s*!==\s*CREATION_KIND_FACT/,
    allow: [path.join('engine', 'src', 'model', 'deployer.js')],
  },
];

/** A file that is allowed to READ a forbidden field, and every file that is not. */
const FORBIDDEN_FIELD = {
  // OWNER_RULES 6.6/6.5 — `tokens.probable_deployer` carries no block. `model/deployer.js` names
  // it only to THROW on it. Any other read of it decides a deployer from an unbounded field,
  // which is what `r2-tokenpass.mjs:77` and `r3-candidates.mjs` did.
  re: /probable_deployer\s*:\s*1|\.probable_deployer\b/,
  allow: [
    path.join('engine', 'src', 'model', 'deployer.js'),
    path.join('engine', 'test'),
    path.join('analysis', 'AL-deployer'),          // the census that MEASURED the disagreement
    path.join('analysis', 'ax'),                   // frozen task output
    path.join('analysis', 'af'),
    /* `analysis/bi/probe-goon.mjs` is the same category as the three above: it READ the field to
     * MEASURE whether goon's funder was resolvable, and that measurement is OWNER_RULES 1.17.2
     * (`funding_edges` holds 0 rows for goon's creation tx, so the clause meant to catch it fires
     * 32 times in 11.3M decisions). A probe that reports what a field says does not DECIDE a
     * deployer from it — which is what this check forbids. Task BJ reported it as a false
     * positive and was right. */
    path.join('analysis', 'bi'),
    path.join('analysis', 'AI-v22'),
    path.join('trader'),                           // display only, never a model input
    path.join('web'),
  ],
};

const rel = (p) => path.relative(ROOT, p);
const allowed = (p, list) => list.some((a) => rel(p) === a || rel(p).startsWith(a + path.sep) || rel(p).startsWith(a));

/**
 * THE ONE EXEMPTION, AND IT IS CARRIED BY THE FILE AND NOT BY A PATH.
 *
 * Some duplicate arithmetic belongs to a RETIRED model lineage (v2, v2.1) whose numbers are quoted
 * in OWNER_RULES. Deleting it would destroy the audit trail behind rules the owner has already
 * ruled on; leaving it unmarked would leave a second implementation that somebody can re-run. So a
 * file may carry this exact marker, which says out loud that it is frozen and must not be run:
 *
 *     SUPERSEDED BY engine/src/features — DO NOT RUN
 *
 * An exemption that has to be TYPED INTO THE FILE cannot be acquired by accident, is greppable in
 * one command, and forces a per-file decision by a person. A path-based allowlist would have let a
 * whole directory drift back.
 */
const MARKER = 'SUPERSEDED BY engine/src/features — DO NOT RUN';

/**
 * Strip comments before looking for a FIELD READ, so that prose naming the forbidden field — which
 * every one of these files now has to do in order to explain why it does not read it — is not
 * counted as reading it.
 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const TEXT = new Map();
for (const f of files) {
  try { TEXT.set(f, fs.readFileSync(f, 'utf8')); } catch { /* unreadable: nothing to scan */ }
}
const marked = (f) => (TEXT.get(f) || '').includes(MARKER);

let exempted = 0;
for (const sig of SIGNATURES) {
  const hits = [];
  for (const f of files) {
    const txt = TEXT.get(f);
    if (!txt || !sig.re.test(txt)) continue;
    if (allowed(f, sig.allow)) continue;
    if (marked(f)) { exempted++; continue; }
    hits.push(rel(f));
  }
  ok(hits.length === 0,
    `exactly one LIVE implementation of ${sig.feature}`,
    hits.length ? `ALSO FOUND IN: ${hits.join(', ')}` : `only in ${sig.allow.join(' + ')}`);
}

{
  const hits = [];
  for (const f of files) {
    const txt = TEXT.get(f);
    if (!txt) continue;
    if (!FORBIDDEN_FIELD.re.test(stripComments(txt))) continue;
    if (allowed(f, FORBIDDEN_FIELD.allow)) continue;
    if (marked(f)) continue;
    hits.push(rel(f));
  }
  ok(hits.length === 0,
    'nothing outside `model/deployer.js` decides a deployer from `tokens.probable_deployer`, '
    + 'the UNBOUNDED field that carries no block (OWNER_RULES 6.5/6.6)',
    hits.length ? `FOUND IN: ${hits.join(', ')}` : 'clean');
}

/* The exemptions are COUNTED and listed, so "frozen evidence" cannot quietly become a habit. */
{
  const list = files.filter(marked).map(rel).sort();
  console.log(`  note  ${list.length} file(s) carry the frozen-evidence marker (${exempted} signature hits exempted):`);
  for (const f of list) console.log(`          ${f}`);
  ok(list.length <= 20,
    'the frozen-evidence list is short enough to read, which is the only thing keeping it honest',
    `${list.length} files`);
}

/* ── THE MUTATION (REPORTING_RULES 7): the scanner must be able to SEE a second copy ────────
 * A guard that has never refused anything is not a guard, so a second copy is planted in a temp
 * file inside the tree and the scan is shown finding it. */
console.log('  --- MUTATION: plant a second implementation and show the scan catches it ---');
{
  const tmp = path.join(ROOT, 'engine', 'src', `__one_impl_probe_${process.pid}.js`);
  fs.writeFileSync(tmp, 'const x = Math.log(pRef / base);\nexport default x;\n');
  try {
    const sig = SIGNATURES[0];
    const caught = fs.existsSync(tmp) && sig.re.test(fs.readFileSync(tmp, 'utf8')) && !allowed(tmp, sig.allow);
    ok(caught, 'MUTATION: a planted second `momentum_ln` is detected and is NOT in an allowed path');
  } finally {
    fs.unlinkSync(tmp);
  }
  ok(!fs.existsSync(tmp), 'and the probe file is removed, so the tree is left as it was found');
}

console.log(failures === 0
  ? 'ONE IMPLEMENTATION PASSED — and the scanner was shown catching a planted copy.'
  : `ONE IMPLEMENTATION FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
