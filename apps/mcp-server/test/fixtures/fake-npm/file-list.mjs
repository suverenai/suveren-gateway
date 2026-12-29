// What fake-npm.mjs installs for a package, and the shipped file list (shipped-files.ts) for a lock of such packages, so a
// test that installs with the fake npm runs with the file check enforced, as the gateway does.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The package's bin file starts the shared test server, so a fake package runs like a shipped connector: by its own bin.
const SERVER = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'delayable-mcp-server.mjs')).href;

export function fakePackageFiles(pkg, version) {
  const name = pkg.split('/').pop();
  return {
    'index.js': `// fake-npm fixture package entry\nimport(${JSON.stringify(SERVER)});\n`,
    'package.json': JSON.stringify({ name: pkg, version, bin: { [name]: 'index.js' }, main: 'index.js' }),
  };
}

/** Write a package as npm does: its files, and on POSIX the .bin shim as a link to its bin file (Windows: a plain file). */
export function writeFakePackage(root, pkg, version) {
  const dir = join(root, 'node_modules', ...pkg.split('/'));
  const bins = join(root, 'node_modules', '.bin');
  mkdirSync(dir, { recursive: true }); mkdirSync(bins, { recursive: true });
  for (const [p, c] of Object.entries(fakePackageFiles(pkg, version))) writeFileSync(join(dir, p), c);
  const name = pkg.split('/').pop();
  const shim = join(bins, name);
  rmSync(shim, { force: true });
  // Windows: npm writes <name>, <name>.cmd and <name>.ps1; the .cmd is the one that runs.
  if (process.platform === 'win32') {
    rmSync(`${shim}.cmd`, { force: true });
    writeFileSync(`${shim}.cmd`, `@echo off\r\nnode "%~dp0\\..\\${pkg.split('/').join('\\')}\\index.js" %*\r\n`);
  } else symlinkSync(join('..', ...pkg.split('/'), 'index.js'), shim);
}

/** The file list beside the lock in `locksDir`, for packages as fake-npm.mjs installs them. Call after every lock write. */
export function writeFakeFileList(locksDir) {
  const lock = JSON.parse(readFileSync(join(locksDir, 'package-lock.json'), 'utf8'));
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const list = { formatVersion: 1, algorithm: 'sha256', packages: {} };
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue;
    const pkg = key.replace(/^node_modules\//, '');
    entry.bin ??= { [pkg.split('/').pop()]: 'index.js' }; // as npm's lock records it
    list.packages[key] = { version: entry.version, files: Object.fromEntries(Object.entries(fakePackageFiles(pkg, entry.version)).map(([p, c]) => [p, sha(c)])) };
  }
  writeFileSync(join(locksDir, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(join(locksDir, 'connector-files.json'), JSON.stringify(list));
}
