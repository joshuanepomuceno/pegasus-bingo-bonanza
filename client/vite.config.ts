import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const clientRoot = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Local backend (Codex's dev server, or client/dev/mockServer.ts) listens on 3001 by default.
const backend = process.env.BINGO_SERVER_URL ?? 'http://localhost:3001';

export default defineConfig({
  root: clientRoot,
  plugins: [react(), tailwind()],
  build: { outDir: fileURLToPath(new URL('../dist', import.meta.url)), emptyOutDir: true },
  server: {
    port: 5173,
    fs: { allow: [repoRoot] },
    proxy: { '/api/socket-io': { target: backend, ws: true, changeOrigin: false } },
  },
  preview: { port: 4173, proxy: { '/api/socket-io': { target: backend, ws: true } } },
});
