/** In a team the AI's field list is the one of the version the control plane would give under, not of the newest this gateway ships. */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { registerProfile } from '@hap/core';
import { overviewInput } from '../src/lib/guidance-runtime';
import { howToGetMandate } from '../src/lib/guidance';
import { asCpPeer } from './helpers/internal-peer';

const plot = (v: string, extra: Record<string, unknown> = {}) => ({
  id: `x/plot@${v}`, name: 'Plot', version: v, description: '', requiredGates: ['intent'], ttl: { default: 60, max: 600 }, scopeSchema: { keyOrder: [], fields: {} }, executionContextSchema: { fields: {} },
  boundsSchema: { keyOrder: [], fields: { dig_max: { type: 'number', displayName: 'Digs' }, ...extra } },
});
const WAITS = 'Plot 0.2 is available. An admin of "Sales Vienna" has to enable it first.';
beforeAll(() => { for (const p of [plot('0.1'), plot('0.2', { deep_max: { type: 'number', displayName: 'Deep digs' } })]) registerProfile(p.id, p as never); });
beforeEach(() => { process.env.SUVEREN_INTERNAL_SECRET = 'secret'; });
afterEach(() => { vi.restoreAllMocks(); delete process.env.SUVEREN_INTERNAL_SECRET; });

const ask = async (answer: () => Response, team: string | null = 'g_team') => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(asCpPeer(async () => answer()) as never);
  return overviewInput({ spClient: { getActiveTeamGroupId: async () => team } } as never, undefined, [], { onlyManifests: [], teamAreas: ['plot'] });
};
const fieldsOf = (i: Awaited<ReturnType<typeof ask>>) => Object.keys(i.profileOf?.('plot')?.profile.boundsSchema?.fields ?? {});

it('the version that is used meanwhile, and the sentence about the one that waits', async () => {
  const i = await ask(() => new Response(JSON.stringify({ ok: true, profileId: 'x/plot@0.1', groupName: 'Sales Vienna', waits: { version: '0.2', text: WAITS } })));
  expect(fieldsOf(i)).toEqual(['dig_max']);
  expect(howToGetMandate('plot', 'Plot', i)).toContain(WAITS);
});
it('the settings cannot be read: that is the whole answer', async () => {
  const text = 'The team settings could not be read. Nothing was given. Try again in a moment.';
  const i = await ask(() => new Response(JSON.stringify({ error: 'mandate_refused', code: 'team_settings_unreadable', message: text }), { status: 422 }));
  expect(howToGetMandate('plot', 'Plot', i)).toBe(text);
});
it('no answer: no field list, never the newest as a guess', async () => {
  const i = await ask(() => { throw new Error('down'); });
  expect(i.profileOf?.('plot')).toBeUndefined();
});
it('a personal account: the newest, as before', async () => {
  expect(fieldsOf(await ask(() => { throw new Error('not asked'); }, null))).toEqual(['dig_max', 'deep_max']);
});
