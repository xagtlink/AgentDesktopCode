import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Renderer-only build. The Electron main/preload are built by tsc.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html'), link: resolve(__dirname, 'src/renderer/link.html'), pi: resolve(__dirname, 'src/renderer/pi.html'), terminal: resolve(__dirname, 'src/renderer/link-terminal.html') } },
    target: 'chrome130'
  }
});
