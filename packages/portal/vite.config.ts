import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const root = path.join(import.meta.dirname, 'src', 'web');

// Two pages: the team portal (/) and the separate demo portal (/demo/).
export default defineConfig({
  root,
  plugins: [react()],
  build: {
    outDir: path.join(import.meta.dirname, 'dist', 'web'),
    emptyOutDir: true,
    rollupOptions: {
      input: { index: path.join(root, 'index.html'), demo: path.join(root, 'demo.html') },
    },
  },
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:8080' },
  },
});
