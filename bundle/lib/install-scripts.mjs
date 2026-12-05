/**
 * Which installed packages would run a script at install time.
 *
 * pnpm-lock.yaml (format 9) does not say. So after `npm ci --ignore-scripts` the installed tree is read: a package that declares
 * `preinstall`, `install` or `postinstall`, or that has a `binding.gyp` and no `install` script (npm then runs node-gyp by itself),
 * would have run code on the person's computer had the scripts been on. Every such package must be named in an allowlist
 * (`name@version`); anything else fails the build, so a new dependency with an install script is looked at, not shipped.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** [{ name, version, why }] for every installed package with an install-time script. */
export function findInstallScripts(nodeModules) {
  const found = [];
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.name.startsWith('@')) { visit(path); continue; }
      const pj = join(path, 'package.json');
      if (existsSync(pj)) {
        try {
          const pkg = JSON.parse(readFileSync(pj, 'utf8'));
          const scripts = pkg.scripts ?? {};
          const hooks = ['preinstall', 'install', 'postinstall'].filter((h) => typeof scripts[h] === 'string' && scripts[h].trim() !== '');
          if (hooks.length) found.push({ name: pkg.name ?? entry.name, version: pkg.version, why: hooks.join('+') });
          else if (existsSync(join(path, 'binding.gyp'))) found.push({ name: pkg.name ?? entry.name, version: pkg.version, why: 'binding.gyp (npm would run node-gyp)' });
        } catch { /* unreadable package.json: the install itself would have failed */ }
      }
      visit(join(path, 'node_modules')); // nested copies
    }
  };
  visit(nodeModules);
  return found;
}

/** The packages with install scripts that are not allowlisted (`name@version`). */
export function unallowedInstallScripts(nodeModules, allow = []) {
  return findInstallScripts(nodeModules).filter((p) => !allow.includes(`${p.name}@${p.version}`));
}
