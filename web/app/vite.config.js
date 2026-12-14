import { defineConfig } from 'vite';

// Task E points nginx at /home/apts/web/app/dist, so that is where the build must land.
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    assetsDir: 'assets',
    sourcemap: false
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // dev only: the real API/WS live behind nginx on 7812 (not up yet -> use ?mock=1)
    proxy: {
      '/api': { target: 'http://127.0.0.1:7812', changeOrigin: true },
      '/ws': { target: 'ws://127.0.0.1:7812', ws: true }
    }
  }
});
