/** What the MCP server tells the control plane it ships: every profile of the catalog, with the hash the mandate gate compares. */
import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeProfileHash, getProfile } from '@hap/core';
import { loadProfiles, shippedProfiles } from '../src/lib/profile-loader';

it('names each loaded profile once by its full id, never by its short name, with the hash of its own copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shipped-'));
  const garden = (v: string) => ({ id: `example.com/p/garden@${v}`, version: v, name: 'Garden', description: 'é', boundsSchema: { keyOrder: [], fields: {} } });
  for (const v of ['0.1', '0.2']) writeFileSync(join(dir, `${v}.json`), JSON.stringify(garden(v), null, 3));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ repository: 'x', profiles: { [garden('0.1').id]: '0.1.json', [garden('0.2').id]: '0.2.json', 'example.com/p/gone@0.1': 'missing.json' } }));
  expect(loadProfiles(dir)).toBe(2);
  const mine = shippedProfiles();
  expect(mine).toEqual([garden('0.1'), garden('0.2')].map(p => ({ id: p.id, hash: computeProfileHash(p as never) })));
  for (const p of mine) expect(computeProfileHash(getProfile(p.id)!)).toBe(p.hash);
});
