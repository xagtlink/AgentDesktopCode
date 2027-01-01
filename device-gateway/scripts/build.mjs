// Standalone ESM bundles. Keep notices with each file so selective installs
// (e.g. a gateway without the MCP probe) retain the applicable licenses.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function notices(inputs) {
  const entries = new Map([['AgentDesktopCode', readFileSync(resolve(root, '../LICENSE'), 'utf8')]]);
  // esbuild uses forward slashes, including for pnpm's nested node_modules.
  for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
    if (!bytesInOutput) continue;
    const match = file.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (!match) continue;
    const dir = resolve(root, match[1]);
    const { name, version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const id = name + '@' + version;
    if (entries.has(id)) continue;
    const files = readdirSync(dir).filter(f => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f)).sort();
    if (!files.length) throw Error('Missing license for bundled dependency ' + id);
    entries.set(id, files.map(f => readFileSync(join(dir, f), 'utf8')).join('\n'));
  }
  return [...entries].map(([name, body]) => name + '\n' + body.trim())
    .join('\n\n').split(/\r?\n/).map(line => '// ' + line).join('\n');
}

async function bundle(entry, target, options = {}) {
  const result = await build({
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*'],
    entryPoints: ['src/' + entry + '.ts'],
    outfile: 'dist/' + target + '.mjs',
    write: false,
    metafile: true,
    ...options,
  });
  const file = result.outputFiles[0];
  const license = notices(Object.values(result.metafile.outputs)[0].inputs);
  mkdirSync(dirname(file.path), { recursive: true });
  writeFileSync(file.path, file.text + '\n' + license + '\n');
  execFileSync(process.execPath, ['--check', file.path], { stdio: 'inherit' });
}

// esbuild cannot rename banner bindings when dependencies import createRequire.
const requireBanner = {
  js: 'const require = process.getBuiltinModule("node:module").createRequire(import.meta.url);',
};

await bundle('gateway-main', 'device-gateway', {
  banner: requireBanner,
});
await bundle('xagt-mcp-main', 'xagt-collab-mcp', {
  // Only the Mac packager embeds a default path. Windows resolves it per user.
  define: process.platform === 'darwin' && process.env.LINK_PROFILE_FILE
    ? { 'process.env.LINK_PROFILE_FILE': JSON.stringify(process.env.LINK_PROFILE_FILE) }
    : {},
});
await bundle('mcp-probe', 'mcp-probe', {
  banner: requireBanner,
});
