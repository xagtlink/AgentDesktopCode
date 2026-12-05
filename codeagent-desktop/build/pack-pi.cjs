const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Install the worker outside app.asar. Electron's file filters omit standalone node_modules.
module.exports = async function packPi(context) {
  if (context.electronPlatformName !== 'win32') return;
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('Building the Windows x64 Sage Pi package requires Windows x64 Node.');
  }
  const app = path.resolve(__dirname, '..');
  const worker = process.env.SAGE_PI_WORKER_ROOT || path.resolve(app, '../../AgentWorkersCode/pi');
  if (!fs.existsSync(path.join(worker, 'src/host/desktop-endpoint.ts'))) {
    throw new Error('Set SAGE_PI_WORKER_ROOT to the compatible Sage Pi checkout.');
  }

  const root = path.join(context.appOutDir, 'resources', 'sage-pi');
  const bundleNode = path.join(root, 'node.exe');
  fs.mkdirSync(root, { recursive: true });
  const tsc = require.resolve('typescript/bin/tsc', { paths: [worker] });
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--outDir', path.join(root, 'dist')], { cwd: worker, stdio: 'inherit' });
  for (const name of ['resources', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(worker, name), path.join(root, name), { recursive: true });
  }
  fs.copyFileSync(process.execPath, bundleNode);
  const npm = process.env.npm_execpath?.endsWith('npm-cli.js')
    ? process.env.npm_execpath
    : path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit' });
  execFileSync(bundleNode, ['--input-type=module', '-e', "import './dist/host/server.js'"], { cwd: root, stdio: 'inherit' });
};
