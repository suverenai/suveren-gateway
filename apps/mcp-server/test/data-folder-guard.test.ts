/**
 * A1-2: no connector setting may point into the gateway's data folder. The Files connector (files-mcp 0.1.2) accepted
 * the data folder as its shared folder and saved vault.enc.json and the pairing files from it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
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

  it('a file: URL and a relative path count; an existing file inside the data folder (an ERP company file) does not', () => {
    const w = world();
    writeFileSync(join(w.data, 'company.json'), '{}');
    const rel = join(w.data).replace(process.cwd(), '.');
    const env = {
      URL: pathToFileURL(w.data).href, FILE_INSIDE: join(w.data, 'company.json'), REL: rel,
      WORD: 'dist', HTTPS: 'https://example.com/a/b',
    };
    const hits = pathsTouchingDataFolder(env, w.data).sort();
    expect(hits).toContain('URL');
    expect(hits).not.toContain('FILE_INSIDE');
    expect(hits).not.toContain('WORD');
    expect(hits).not.toContain('HTTPS');
    if (rel.startsWith('.')) expect(hits).toContain('REL');
  });

  it('the start is refused with the approved message (text round item 25.2 B: the setting\'s code name is not said)', () => {
    const w = world();
    expect(() => refuseDataFolderPaths('Files', { FILES_FOLDER: w.data }, w.data)).toThrow(
      `Files is not started: its shared folder may not be the gateway's own data folder, or inside or around it. Choose a folder outside ${w.data}.`,
    );
    expect(() => refuseDataFolderPaths('files', { FILES_FOLDER: join(w.home, 'shared') }, w.data)).not.toThrow();
  });
});

// The wiring: IntegrationManager refuses to spawn a connector whose setting names the data folder (real stdio fixture).
// SUVEREN_DATA_DIR is set to a throwaway folder before the manager is loaded: the test never names a real data folder.
import type { IntegrationConfig } from '../src/lib/integration-registry';
import { vi } from 'vitest';
const TEST_DATA = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const d = mkdtempSync(`${tmpdir()}/df-guard-data-`);
  process.env.SUVEREN_DATA_DIR = d;
  return d;
});
import { IntegrationManager } from '../src/lib/integration-manager';

describe('IntegrationManager does not start such a connector', () => {
  const FIXTURE = join(import.meta.dirname, 'fixtures', 'delayable-mcp-server.mjs');
  const config = (): IntegrationConfig => ({
    id: 'folder-conn', name: 'Folder connector', command: process.execPath, args: [FIXTURE],
    envKeys: { FILES_FOLDER: 'folder-conn.sharedFolder' }, profile: 'files', enabled: true,
  });
  const dataDir = TEST_DATA;
  let im: IntegrationManager | undefined;
  afterEach(async () => { await im?.shutdown(); im = undefined; });

  it('refused with the data folder, started with a folder beside it', async () => {
    im = new IntegrationManager(new Map([['folder-conn', { sharedFolder: dataDir }]]));
    await expect(im.startIntegration(config())).rejects.toThrow(/is not started: its shared folder may not be the gateway's own data folder/);
    expect(im.isRunning('folder-conn')).toBe(false);
    await im.shutdown();
    im = new IntegrationManager(new Map([['folder-conn', { sharedFolder: `${dataDir}-shared` }]]));
    await im.startIntegration(config());
    expect(im.isRunning('folder-conn')).toBe(true);
  });
});
