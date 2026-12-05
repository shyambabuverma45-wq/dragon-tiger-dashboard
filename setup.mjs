import {existsSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import process from 'node:process';

const major = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(major) || major < 22) {
  console.error(
    `Node.js 22 or newer is required (detected ${process.versions.node}).`
  );
  process.exit(1);
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

if (!existsSync('node_modules')) {
  console.log('Installing dependencies...');
  const install = spawnSync(npmCmd, ['install'], {stdio: 'inherit'});
  if (install.status !== 0) {
    process.exit(install.status ?? 1);
  }
}

console.log('Running decideBet unit tests...');
const tests = spawnSync(npmCmd, ['test'], {stdio: 'inherit'});
if (tests.status !== 0) {
  process.exit(tests.status ?? 1);
}

console.log('Starting Dragon Tiger House Exposure Bot on http://localhost:3000 ...');
const dev = spawn(npmCmd, ['run', 'dev'], {stdio: 'inherit'});

function openBrowser(url) {
  const isHeadlessLinux =
    process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  if (isHeadlessLinux || process.env.K_SERVICE || process.env.CI) {
    return;
  }

  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {stdio: 'ignore', detached: true});
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], {stdio: 'ignore', detached: true});
    } else {
      child = spawn('xdg-open', [url], {stdio: 'ignore', detached: true});
    }
    child.on('error', () => {
      // Ignore if no desktop browser opener is available
    });
    child.unref();
  } catch {
    // Ignore browser launch errors in headless environments
  }
}

setTimeout(() => openBrowser('http://localhost:3000'), 1500);

process.on('SIGINT', () => {
  dev.kill('SIGINT');
  process.exit(0);
});
process.on('SIGTERM', () => {
  dev.kill('SIGTERM');
  process.exit(0);
});

dev.on('exit', (code) => process.exit(code ?? 0));
