# Set up APTS locally

Read the [architecture overview](ARCHITECTURE.md) for how the forecasting engine and trader fit together. This guide covers the research and paper-trading components, not the live deployment history.

## Prerequisites
- Node.js 20+ and npm.
- Isolated local workspace. Use fresh local state and synthetic fixtures, never a funded wallet or old trading data.

## Engine and paper trader
From the repository root, install the engine and run its test entry point:
```sh
cd engine
npm ci
npm test
```

In a separate shell, from the repository root:
```sh
cd trader
npm ci
npm run test:paper
```

Review both test entry points and use an isolated machine if configuring networked integrations. The engine's older demo command points to a file not included in this snapshot. Do not use the historical live or deployment scripts to validate this copy.

## Web UI
```sh
cd web/app
npm ci
npm run dev
```
Vite prints its local URL. Use your own synthetic data when wiring the UI to the engine: the captured stream and state files were left out. For static hosting, use `npm run build` from the same package and serve its generated `dist` directory. No production service or historical database is required for the static build itself.

This public snapshot includes the engine, paper-trader package, and web UI. Historical live deployment, operations, and experimental research directories are not included.
