/**
 * Create boing-wallet-extension.zip for Chrome Web Store (extension folder only).
 * Run: node scripts/zip-extension.js (or pnpm run zip:extension)
 */

import { execSync } from 'child_process';
import { readdirSync, rmSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const extDir = path.join(root, 'extension');
const outZip = path.join(root, 'boing-wallet-extension.zip');

const isWin = process.platform === 'win32';
const storeTestnetRpc = process.env.VITE_BOING_TESTNET_RPC?.trim() || 'https://testnet-rpc.boing.network';
execSync('pnpm build:extension', {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, VITE_BOING_TESTNET_RPC: storeTestnetRpc },
});
// Build inputs that Chrome never reads: keep them out of the store package.
const excludedRootFiles = new Set(['manifest.base.json']);
const bundledEntries = readdirSync(extDir).filter((name) => {
  if (name.endsWith('.map') || name.endsWith('.ts')) return false;
  if (excludedRootFiles.has(name) || name.startsWith('.')) return false;
  const fullPath = path.join(extDir, name);
  if (statSync(fullPath).isDirectory()) return ['icons', 'fonts', 'images'].includes(name);
  // .svg: popup header logo-mark.svg (was dropped, so the header showed a broken image).
  return ['.html', '.js', '.css', '.json', '.svg', '.png', '.webp'].includes(path.extname(name));
});
const archiveEntries = bundledEntries.join(', ');

if (isWin) {
  // Windows PowerShell 5.1's Compress-Archive writes backslash entry names, which are not valid zip paths (AMO rejects them).
  // bsdtar (bundled with Windows 10+) writes spec-compliant forward-slash entries.
  rmSync(outZip, { force: true });
  execSync(`tar -a -c -f "${outZip}" --exclude=".*" --exclude="*.map" ${bundledEntries.map((entry) => `"${entry}"`).join(' ')}`, { cwd: extDir });
} else {
  execSync(
    `zip -r '${outZip}' ${bundledEntries.map((entry) => `'${entry}'`).join(' ')} -x "*.map" -x "*/.*"`,
    { cwd: extDir }
  );
}

console.log('Created:', outZip);
console.log('Pinned store testnet RPC:', storeTestnetRpc);
