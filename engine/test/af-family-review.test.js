/**
 * OWNER_RULES 3.21e / 3.21d — THE 7-DAY LIVE PRECISION REVIEW'S GUARDS, PROVEN TO FIRE.
 *
 * REPORTING_RULES 7: *a guard counts only when a test proves it triggers.* The review tool's whole
 * value is a set of REFUSALS — it refuses to report without a stamped start, refuses to re-open and
 * reset its own clock, refuses to compute a precision figure before 7 days have elapsed, and
 * declares itself invalid if the rule is retuned mid-review. Each of those is made to happen below.
 *
 * It runs entirely inside a throwaway database named by `APTS_MONGO_DB`, which it drops at the end,
 * so it never reads or writes the live `af_launch_scores` or `af_reviews`.
 */
import { MongoClient } from 'mongodb';
import { execFileSync } from 'node:child_process';
const DB = 'apts_az_reviewguard';
const URL = 'mongodb://127.0.0.1:28017';
const run = (args=[]) => execFileSync('node', ['tools/af-family-review.mjs', ...args],
  { cwd: '/home/apts/engine', env: { ...process.env, APTS_MONGO_DB: DB }, encoding: 'utf8' });
const c = new MongoClient(URL); await c.connect(); const d = c.db(DB);
await d.dropDatabase();
let checks=0, fails=0, guards=0;
const ok=(b,m)=>{checks++; if(b) console.log('  ok    '+m); else {fails++; console.log('  FAIL  '+m);} };
const guard=(b,m)=>{ if(b) guards++; ok(b,(b?'GUARD FIRES: ':'')+m); };

// 1. no review open -> refuses to report
guard(/NO REVIEW IS OPEN/.test(run()) , 'G1 with no review stamped, it REFUSES to report a number at all');
// 2. open it
const o = run(['--open']); ok(/OPENED/.test(o), 'G2 --open stamps the review');
// 3. re-open is refused
guard(/ALREADY OPEN/.test(run(['--open'])), 'G3 a SECOND --open is REFUSED — re-opening would reset the clock and discard the evidence (3.17.4)');
// 4. add NEW launches after the stamp, then prove it refuses to report before 7 days
const rev = await d.collection('af_reviews').findOne({});
await d.collection('af_launch_scores').insertMany([
  { _id:'0xa1', scored_ts: rev.opened_ts+1000, flagged:true,  af_flagged:false, family_flagged:true,  flagged_by:['template_family'], score:0,   family:{known:true,flagged:true} },
  { _id:'0xa2', scored_ts: rev.opened_ts+2000, flagged:true,  af_flagged:true,  family_flagged:false, flagged_by:['launch_score'],    score:100, family:{known:false,flagged:false} },
  { _id:'0xa3', scored_ts: rev.opened_ts+3000, flagged:false, af_flagged:false, family_flagged:false, flagged_by:[],                  score:0,   family:{known:true,flagged:false} },
]);
const early = run();
guard(/REFUSING TO REPORT PRECISION/.test(early) && !/precision \d/.test(early),
  'G4 with 3 NEW launches on the books and the clock at 0 days, it REFUSES and does NOT compute a precision figure');
ok(/NEW launches scored since open: 3/.test(early), 'G4b it still reports the COUNT, which commits to nothing');
// 5. back-date the stamp past 7 days -> it now reports
await d.collection('af_reviews').updateOne({}, { $set: { opened_ts: rev.opened_ts - 8*86400000, closes_ts: rev.closes_ts - 8*86400000 } });
const late = run();
ok(/PRECISION ON NEW LAUNCHES ONLY/.test(late), 'G5 once 7 days have elapsed it DOES report — the guard is a clock, not a refusal to ever measure');
ok(/union \(either half\)/.test(late) && /template family/.test(late) && /AF launch score/.test(late),
  'G5b and it splits the union by which half flagged, which is what the review is for');
ok(/BASELINE on the same population/.test(late), 'G5c with the matched base rate beside it (3.21b)');
// 6. a rule change during the review is DETECTED
await d.collection('af_reviews').updateOne({}, { $set: { 'rule_fingerprint.family_min_prior_bad_rate': 0.80 } });
guard(/THE RULE HAS CHANGED SINCE THE REVIEW OPENED/.test(run()),
  'G6 a retune during the review is DETECTED and the review declares itself INVALID — 3.21d\'s prohibition is falsifiable, not merely stated');
await d.dropDatabase(); await c.close();
console.log(`\n${fails?'FAIL':'PASS'} — ${checks} checks, ${fails} failures, ${guards} guards PROVEN TO FIRE  (throwaway db ${DB} dropped)`);
process.exit(fails?1:0);
