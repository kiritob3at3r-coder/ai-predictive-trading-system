'use strict';
/**
 * Where the fill model gets "the real swaps in blocks b+1..b+k".
 *
 *  - mock mode: the engine's own `trade` stream, buffered per block in market.js
 *  - real mode: raw_swaps from the indexer, through the READ-ONLY wrapper
 *
 * Chosen by config.engine.mode alone. Both implementations satisfy the same interface, so the
 * switch from mock to real is a config flag, never a rewrite.
 */
const readonly = require('../db/readonly');
const { config } = require('../config');

class StreamSwapSource {
  constructor(markets) { this.markets = markets; this.kind = 'engine_stream'; }
  async swapsInBlocks(token, from, to) {
    if (!this.markets.has(token)) return [];
    return this.markets.book(token).swapsInBlocks(from, to);
  }
  headBlock() { return this.markets.headBlock; }
}

class IndexerSwapSource {
  constructor(markets) { this.markets = markets; this.kind = 'indexer_raw_swaps'; }
  async swapsInBlocks(token, from, to) {
    const col = await readonly.collection('raw_swaps');
    // uses the token_1_ts_-1 index; the block window keeps the candidate set tiny
    const rows = await col.findArray(
      { token, block: { $gte: from, $lte: to } },
      { projection: { block: 1, log_index: 1, direction: 1, quote_usd: 1, attributed_wallet: 1, ts: 1 }, limit: 5000 }
    );
    return rows
      .filter((r) => Number.isFinite(Number(r.quote_usd)))
      .sort((a, b) => (a.block - b.block) || ((a.log_index || 0) - (b.log_index || 0)))
      .map((r) => ({ block: r.block, side: r.direction === 'sell' ? 'sell' : 'buy',
        usd: Number(r.quote_usd), wallet: r.attributed_wallet, ts: r.ts }));
  }
  headBlock() { return this.markets.headBlock; }
}

function makeSwapSource(markets, mode) {
  const m = mode || config.engine.mode;
  return m === 'real' ? new IndexerSwapSource(markets) : new StreamSwapSource(markets);
}

module.exports = { makeSwapSource, StreamSwapSource, IndexerSwapSource };
