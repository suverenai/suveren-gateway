/**
 * A1-2: no connector setting may point into the gateway's data folder. The Files connector (files-mcp 0.1.2) accepted
 * the data folder as its shared folder and saved vault.enc.json and the pairing files from it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathsTouchingDataFolder, refuseDataFolderPaths } from '../src/lib/data-folder-guard';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function world() {
  const root = mkdtempSync(join(tmpdir(), 'df-guard-')); roots.push(root);
  const data = join(root, 'home', '.suveren');
  mkdirSync(join(data, 'integrations'), { recursive: true });
  mkdirSync(join(root, 'home', 'shared'), { recursive: true });
  return { root, data, home: join(root, 'home') };
}

describe('a connector setting that names the data folder is refused', () => {
  it('the folder itself, a folder inside it, a folder that contains it, a link to it', () => {
    const w = world();
    symlinkSync(w.data, join(w.root, 'link'));
    const env = {
      SAME: w.data, SAME_SLASH: `${w.data}/`, INSIDE: join(w.data, 'integrations'), NEW_INSIDE: join(w.data, 'not-yet', 'x'),
      PARENT: w.home, LINK: join(w.root, 'link'), DOTS: join(w.home, 'shared', '..', '.suveren'),
      OK: join(w.home, 'shared'), OK_SIBLING: `${w.data}-files`, KEY: 'sk_live_abc', REL: '.suveren',
    };
    expect(pathsTouchingDataFolder(env, w.data).sort()).toEqual(['DOTS', 'INSIDE', 'LINK', 'NEW_INSIDE', 'PARENT', 'SAME', 'SAME_SLASH']);
  });

  it('the start is refused with a message that names the setting', () => {
    const w = world();
    expect(() => refuseDataFolderPaths('files', { FILES_FOLDER: w.data }, w.data)).toThrow(/files: not started.*FILES_FOLDER/);
    expect(() => refuseDataFolderPaths('files', { FILES_FOLDER: join(w.home, 'shared') }, w.data)).not.toThrow();
  });
});

// The wiring: IntegrationManager refuses to spawn a connector whose setting names the data folder (real stdio fixture).
import { homedir } from 'node:os';
import { IntegrationManager } from '../src/lib/integration-manager';
import type { IntegrationConfig } from '../src/lib/integration-registry';

describe('IntegrationManager does not start such a connector', () => {
  const FIXTURE = join(import.meta.dirname, 'fixtures', 'delayable-mcp-server.mjs');
  const config = (): IntegrationConfig => ({
    id: 'folder-conn', name: 'Folder connector', command: process.execPath, args: [FIXTURE],
    envKeys: { FILES_FOLDER: 'folder-conn.sharedFolder' }, profile: 'files', enabled: true,
  });
  const dataDir = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
  let im: IntegrationManager | undefined;
  afterEach(async () => { await im?.shutdown(); im = undefined; });

  it('refused with the data folder, started with a folder beside it', async () => {
    im = new IntegrationManager(new Map([['folder-conn', { sharedFolder: dataDir }]]));
    await expect(im.startIntegration(config())).rejects.toThrow(/not started.*FILES_FOLDER/);
    expect(im.isRunning('folder-conn')).toBe(false);
    await im.shutdown();
    im = new IntegrationManager(new Map([['folder-conn', { sharedFolder: `${dataDir}-shared` }]]));
    await im.startIntegration(config());
    expect(im.isRunning('folder-conn')).toBe(true);
  });
});
