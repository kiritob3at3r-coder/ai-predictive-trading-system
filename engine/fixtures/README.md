Fixtures for task B's derived collections (CONTRACT §1), used while `crews`, `crew_launches`
and `follow_edges` are still empty in the indexer.

They are only loaded when `APTS_DERIVED_FIXTURES=1`. The live engine never reads them:
`APTS_DERIVED_MODE=auto` (the default) detects the real collections and switches over on its
own as soon as task B fills them — a config flag, not a code change.

`token_outcomes.json` is deliberately absent: task B has already filled that collection, so
the backtest uses the real thing.
