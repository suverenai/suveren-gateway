/**
 * Where the installed connectors live, and how a new set replaces the old one without touching it.
 *
 * Every install goes into a fresh folder `<integrations>/trees/<name>/` (its own node_modules), is checked there, and only
 * then does one small file, `current-tree.json`, name it as the active tree (written to a temporary file and renamed, so a
 * reader sees the old name or the new one, never half). A connector that is running keeps running from the tree it started
 * in; nothing is deleted under it. This matters most on Windows, where a loaded `.node` binary cannot be deleted.
 * Old trees are removed at the next start of the gateway, when nothing runs from them (best effort; a failure is only logged).
 *
 * With no pointer file (a copy installed by the Windows installer, the Docker image, or a test stack), the active tree is
 * the integrations folder itself, as before.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';

const POINTER = 'current-tree.json';

/** The folder whose `node_modules` is in use now. */
export function activeTreeRoot(integrationsDir: string): string {
  try {
    const p = JSON.parse(readFileSync(join(integrationsDir, POINTER), 'utf8')) as { name?: unknown };
    checkDataFormat(join(integrationsDir, POINTER), p);
    if (typeof p.name === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(p.name)) {
      const root = join(integrationsDir, 'trees', p.name);
      if (existsSync(join(root, 'node_modules'))) return root;
    }
  } catch (err) {
    if (isDataFileFormatError(err)) throw err; // a newer gateway's pointer: refused, never another tree
    /* no pointer, or unreadable: the folder itself */
  }
  return integrationsDir;
}

/** A new, empty tree folder to install into. */
export function newTree(integrationsDir: string): { name: string; root: string } {
  const name = `t${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const root = join(integrationsDir, 'trees', name);
  mkdirSync(root, { recursive: true });
  return { name, root };
}

/** Make `name` the active tree, atomically. */
export function switchTo(integrationsDir: string, name: string): void {
  const tmp = join(integrationsDir, `${POINTER}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ version: 1, name }));
  renameSync(tmp, join(integrationsDir, POINTER));
}

/** Remove every tree but the active one. Call only when no connector runs from them (at start). Never throws. */
export function removeOldTrees(integrationsDir: string, log: (m: string) => void = () => {}): void {
  const active = activeTreeRoot(integrationsDir);
  // The flat install an older gateway made (before trees): once a tree is active nothing reads it, and Node would still look
  // in it for a library a connector does not bring. It is ours, so it goes with the old trees.
  if (active !== integrationsDir) {
    const flat = join(integrationsDir, 'node_modules');
    try {
      if (existsSync(flat)) { rmSync(flat, { recursive: true, force: true }); log('removed the old flat connector install (node_modules) left by an earlier gateway'); }
    } catch (err) { log(`could not remove the old flat connector install: ${err instanceof Error ? err.message : String(err)}`); }
  }
  const dir = join(integrationsDir, 'trees');
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const root = join(dir, name);
    if (root === active) continue;
    try { rmSync(root, { recursive: true, force: true }); } catch (err) { log(`could not remove the old connector tree ${name}: ${err instanceof Error ? err.message : String(err)}`); }
  }
}
