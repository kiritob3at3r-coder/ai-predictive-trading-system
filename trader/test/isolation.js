'use strict';
/**
 * TASK AR — ONE PLACE THAT OWNS EVERY SHARED MUTABLE NAME THE SUITE TOUCHES.
 *
 * WHY THIS FILE EXISTS. The trading-switch safety test has now failed three times for collisions
 * rather than defects, and once cost a deploy because the lead read the failure as a regression:
 *
 *   - task AP: `engine/test/calibration.test.js` died on EADDRINUSE 127.0.0.1:7899 because
 *     ANOTHER SESSION's engine held 7899;
 *   - task AQ: `tradingswitch` errored on ECONNREFUSED 127.0.0.1:7952 and passed standalone;
 *   - task AR (REPRODUCED, on the server, 2026-09-24 23:56): two `node test/run.js` runs were
 *     live at once — pid 1324911 (another session) and pid 1331957 (this one) — both bound
 *     7951/7952/7960 and both wrote the `apts_test` database. `tradingswitch` case (1) then
 *     reported **"1 order(s) placed with APTS_TRADING_ENABLED unset"**. No order was placed by
 *     the trader under test: the row was the OTHER run's, read out of the database they share.
 *     A safety test that can report a safety violation that did not happen is worse than no test.
 *
 * THE RULE THIS FILE IMPLEMENTS. A test never names a port and never names a database. It asks
 * the kernel for a port (bind 0, read back what was actually assigned) and it asks this module
 * for a database name that belongs to this run alone. Nothing here is a guess: the port is the
 * one the kernel handed out, read off the socket, and it is passed to the code under test.
 *
 * WHY ALL OF A RUN'S PORTS ARE ALLOCATED AT ONCE. `allocPorts(n)` holds every socket open
 * SIMULTANEOUSLY before releasing any of them. While a socket is open the kernel cannot hand the
 * same port to anybody else, so two concurrent runs are guaranteed to be given disjoint sets —
 * which a bind-read-close-repeat loop does not guarantee. The ephemeral range on this box is
 * 32768-60999 (`/proc/sys/net/ipv4/ip_local_port_range`), so an assigned port can also never
 * collide with one of the old hard-coded numbers (7846-7973) still held by somebody's leftovers.
 *
 * WHERE A SERVER LIVES IN THIS PROCESS, IT BINDS 0 DIRECTLY — see `listen0` / `wsServer0`. That
 * is strictly better than allocating, because the socket is never released in between.
 */
const net = require('net');
const crypto = require('crypto');

/* ------------------------------------------------------------------ the run's identity */

/**
 * One id per RUN, inherited by every child through the environment, so that the suites in one
 * `test/run.js` invocation share a database (as they always have) while two concurrent
 * invocations cannot. A test file run on its own gets an id of its own.
 */
const RUN_ID = process.env.APTS_TEST_RUN_ID
  || `${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
process.env.APTS_TEST_RUN_ID = RUN_ID;

/**
 * The throwaway database. `TEST_APTS_DB` still overrides it, because that is how the existing
 * suites and the pm2-free dev scripts point somewhere specific — but the DEFAULT is no longer the
 * single shared name `apts_test`, which is what two runs were fighting over.
 */
const TEST_DB = process.env.TEST_APTS_DB || `apts_test_${RUN_ID}`;
process.env.TEST_APTS_DB = TEST_DB;

/**
 * Set here, at require time, because `src/config.js` reads `APTS_MONGO_DB` when it is required and
 * several suites require it transitively. Any test file that requires this module FIRST is
 * pointed at the run's own database without having to remember to say so.
 */
process.env.APTS_MONGO_DB = TEST_DB;

/* ------------------------------------------------------------------------- port allocation */

/** Bind 0 on 127.0.0.1 and resolve with the still-OPEN server and the port the kernel assigned. */
function holdOne() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => resolve({ srv: s, port: s.address().port }));
  });
}

/**
 * Ask the kernel for `n` ports, holding every socket open until all `n` are in hand, then release
 * them together and return the numbers. Use this ONLY for a port that a CHILD PROCESS must bind
 * (it cannot inherit our socket); anything binding in this process should use `listen0`.
 * @param {number} n
 * @returns {Promise<number[]>}
 */
async function allocPorts(n) {
  const held = [];
  try {
    for (let i = 0; i < n; i++) held.push(await holdOne());
    const ports = held.map((h) => h.port);
    if (new Set(ports).size !== ports.length) throw new Error(`the kernel handed out a duplicate port: ${ports}`);
    return ports;
  } finally {
    await Promise.all(held.map((h) => new Promise((r) => h.srv.close(r))));
  }
}

/**
 * Listen on an ephemeral port and return the port the kernel actually assigned. No number is
 * chosen, guessed or re-used — the socket stays bound from here on.
 * @param {import('http').Server} server
 * @returns {Promise<number>}
 */
function listen0(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

/**
 * The same, for a `ws` server: construct it on port 0 and read the assignment back.
 * @returns {Promise<{wss: any, port: number}>}
 */
function wsServer0(WebSocketServer, opts = {}) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer(Object.assign({ host: '127.0.0.1', port: 0 }, opts));
    wss.once('error', reject);
    wss.once('listening', () => resolve({ wss, port: wss.address().port }));
  });
}

module.exports = { RUN_ID, TEST_DB, allocPorts, listen0, wsServer0 };
