'use strict';
/**
 * PAPER-ONLY TEST — fails if this tree gains any ability to move real money.
 *
 *   node test/paperonly.test.js      (or: npm run test:paper)
 *
 * It greps every source file for private keys, signers and RPC write methods, checks that no
 * signing library is a dependency, and confirms the locked paper_only flag.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

// Patterns are assembled from fragments so this test file never matches itself.
const P = (a, b) => new RegExp(a + b, 'i');
const BANNED = [
  { name: 'private key', re: P('private', '[_-]?key') },
  { name: 'secret key', re: P('secret', '[_-]?key') },
  { name: 'mnemonic / seed phrase', re: P('mnemo', 'nic|seed[_-]?phrase') },
  { name: 'keystore', re: P('key', 'store') },
  { name: 'transaction signing', re: P('sign', '(Transaction|Typed|Message|Tx)\\b') },
  { name: 'eth_sendTransaction', re: P('eth_send', 'Transaction') },
  { name: 'eth_sendRawTransaction', re: P('eth_send', 'RawTransaction') },
  { name: 'personal_sign / unlock', re: P('personal_', '(sign|unlockAccount)') },
  { name: 'wallet construction', re: P('new\\s+(ethers\\.)?', 'Wallet\\s*\\(') },
  { name: 'signer library', re: P('require\\([\'"](ethers|web3|viem|@ethersproject', ')') }
];
const BANNED_DEPS = ['ethers', 'web3', 'viem', 'web3-eth-accounts', '@ethersproject/wallet', 'bip39', 'hdkey'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'data', 'test'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js') || e.name.endsWith('.json')) out.push(p);
  }
  return out;
}

function scan(files) {
  const hits = [];
  for (const f of files) {
    const src = typeof f.src === 'string' ? f.src : fs.readFileSync(f, 'utf8');
    const rel = f.rel || path.relative(ROOT, f);
    for (const b of BANNED) {
      const m = src.match(b.re);
      if (m) hits.push(`${rel}: ${b.name} ("${String(m[0]).slice(0, 40)}")`);
    }
  }
  return hits;
}

console.log('\npaper-only enforcement\n');

const files = walk(ROOT);
check(`scanned ${files.length} source files (src/, dev/, config)`, () => files.length >= 4);

check('no private keys, signers or RPC write methods anywhere in the tree', () => {
  const hits = scan(files);
  if (hits.length) throw new Error(hits.join(' | '));
  return true;
});

check('negative control: the scan DOES catch a file that signs a transaction', () => {
  const evil = [{ rel: 'src/evil.js', src: 'const pk = process.env.PRIVATE' + '_KEY;\nwallet.sign' + 'Transaction(tx);\n' }];
  if (scan(evil).length < 2) throw new Error('the scan missed an obvious signer — it proves nothing');
  return true;
});

check('no signing library is a dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const deps = Object.keys(Object.assign({}, pkg.dependencies, pkg.devDependencies));
  const bad = deps.filter((d) => BANNED_DEPS.includes(d));
  if (bad.length) throw new Error('banned dependency: ' + bad.join(', '));
  return true;
});

check('installed packages contain no signing library', () => {
  const nm = path.join(ROOT, 'node_modules');
  if (!fs.existsSync(nm)) return true;
  const installed = fs.readdirSync(nm);
  const bad = installed.filter((d) => BANNED_DEPS.includes(d));
  if (bad.length) throw new Error('banned package installed: ' + bad.join(', '));
  return true;
});

check('rules.LOCKED.paper_only is true and frozen', () => {
  const { LOCKED } = require('../src/trader/rules');
  if (LOCKED.paper_only !== true) throw new Error('paper_only is not true');
  if (!Object.isFrozen(LOCKED)) throw new Error('LOCKED is not frozen');
  let threw = false;
  try { LOCKED.paper_only = false; } catch (e) { threw = true; }
  if (LOCKED.paper_only !== true) throw new Error('paper_only could be changed at runtime');
  return true;
});

check('paper_only cannot be proposed as a tunable', () => {
  const { validateTunables } = require('../src/trader/rules');
  let threw = null;
  try { validateTunables({ paper_only: false }); } catch (e) { threw = e; }
  if (!threw || threw.code !== 'LOCKED_VALUE') throw new Error('paper_only was accepted as a tunable');
  return true;
});

console.log('');
if (failures) { console.log(`PAPER-ONLY TEST FAILED — ${failures} violation(s).`); process.exit(1); }
console.log('PAPER-ONLY TEST PASSED — no keys, no signing, no RPC writes in this tree.');
process.exit(0);
