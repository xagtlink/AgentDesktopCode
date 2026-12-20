// Standalone bundles for the device gateway entries. Output mirrors the
// management-server packaging style: one ESM file, node builtins external.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['node:*'],
  banner: { js: '// Built by apps/device-gateway/scripts/build.mjs — do not edit.' },
};
const scheduleNotices = ['@js-temporal/polyfill', 'jsbi'].map(pkg =>
  pkg + '\n' + readFileSync(resolve(root, 'node_modules', pkg, 'LICENSE'), 'utf8').trim()
).join('\n\n').split('\n').map(line => '// ' + line).join('\n');
await build({
  ...shared,
  banner: { js: shared.banner.js + '\n' + scheduleNotices },
  entryPoints: [resolve(root, 'src/gateway-main.ts')],
  outfile: resolve(root, 'dist/device-gateway.mjs'),
});
await build({
  ...shared,
  // The Link packager supplies the profile location, never the file contents.
  define: process.env.LINK_PROFILE_FILE
    ? { 'process.env.LINK_PROFILE_FILE': JSON.stringify(process.env.LINK_PROFILE_FILE) }
    : {},
  entryPoints: [resolve(root, 'src/xagt-mcp-main.ts')],
  outfile: resolve(root, 'dist/xagt-collab-mcp.mjs'),
});
await build({
  ...shared,
  banner: { js: shared.banner.js + '\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  entryPoints: [resolve(root, 'src/mcp-probe.ts')],
  outfile: resolve(root, 'dist/mcp-probe.mjs'),
});
