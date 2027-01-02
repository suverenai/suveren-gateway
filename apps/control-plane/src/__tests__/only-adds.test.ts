/** When may an older version of a profile stand in for a newer one that waits for the team's admin? (lib/only-adds.ts) */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateProfile } from '@hap/core';
import { onlyAdds } from '../lib/only-adds';

const BASE = {
  id: 'x/garden@0.1', version: '0.1', name: 'Garden', description: 'd', whatsNew: 'w',
  boundsSchema: {
    actionTypes: ['water'], keyOrder: ['profile', 'daily_max', 'access'],
    fields: {
      daily_max: { type: 'number', displayName: 'Per day', description: 'Empty: none.', maximum: 10, appliesTo: ['water'], boundType: { kind: 'cumulative_count', window: 'daily' } },
      access: { type: 'string', required: true, boundType: { kind: 'enum', values: ['all', 'none'] } },
    },
  },
  scopeSchema: { keyOrder: ['place'], fields: { place: { type: 'string', enum: ['bed', 'lawn'], constraint: { requiredFor: ['water'] } } } },
  executionContextSchema: { fields: {} }, content_binding: { version: 1, kind: 'text', fields: ['a'] }, requiredGates: ['intent'], ttl: { default: 60, max: 600 },
};
type Draft = Record<string, any>;
const changed = (f: (d: Draft) => void): object => { const d = structuredClone(BASE) as Draft; f(d); return d; };

describe('only adds permission', () => {
  it.each<[string, (d: Draft) => void]>([
    ['nothing but the words for the version', d => { Object.assign(d, { id: 'x/garden@0.2', version: '0.2', name: 'The garden', description: 'e', whatsNew: 'v' }); }],
    ['a longer maximum duration', d => { d.ttl.max = 601; }],
    ['keys in another order', d => { const t = d.ttl; delete d.ttl; d.ttl = { max: t.max, default: t.default }; }],
  ])('%s', (_w, f) => { expect(onlyAdds(BASE, changed(f))).toBe(true); });
});

describe('any other difference counts as restricting', () => {
  it.each<[string, (d: Draft) => void]>([
    ['a further choice', d => { d.scopeSchema.fields.place.enum.push('roof'); }],
    ['a higher maximum', d => { d.boundsSchema.fields.daily_max.maximum = 11; }],
    ['a field\'s display name', d => { d.boundsSchema.fields.daily_max.displayName = 'Each day'; }],
    ['no duration at all', d => { delete d.ttl; }],
    ['a shorter maximum duration', d => { d.ttl.max = 599; }],
    ['another default duration', d => { d.ttl.default = 120; }],
    ['a maximum that is no number', d => { d.ttl.max = '601'; }],
    ['a choice gone', d => { d.scopeSchema.fields.place.enum = ['bed']; }],
    ['a choice swapped for another', d => { d.scopeSchema.fields.place.enum = ['bed', 'roof', 'wall']; }],
    ['the choices in another order (a switch is ordered by what it allows)', d => { d.boundsSchema.fields.access.boundType.values = ['none', 'all', 'some']; }],
    ['the list of choices gone altogether', d => { delete d.scopeSchema.fields.place.enum; }],
    ['a lower maximum', d => { d.boundsSchema.fields.daily_max.maximum = 9; }],
    ['a maximum that is new', d => { d.scopeSchema.fields.place.maximum = 9; }],
    ['a field now required', d => { d.boundsSchema.fields.daily_max.required = true; }],
    ['a field no longer required', d => { d.boundsSchema.fields.access.required = false; }],
    ['a default', d => { d.boundsSchema.fields.daily_max.default = 0; }],
    ['a new field, required or not', d => { d.boundsSchema.fields.weekly_max = { type: 'number' }; }],
    ['a limit gone', d => { delete d.boundsSchema.fields.daily_max; }],
    ['a limit that applies to other actions', d => { d.boundsSchema.fields.daily_max.appliesTo.push('cut'); }],
    ['a further action type', d => { d.boundsSchema.actionTypes.push('cut'); }],
    ['a scope field needed for an action', d => { d.scopeSchema.fields.place.constraint.requiredFor.push('cut'); }],
    ['an "at least one of" rule', d => { d.scopeSchema.atLeastOne = [{ fields: ['place'] }]; }],
    ['another meaning of an empty value, said only in words', d => { d.boundsSchema.fields.daily_max.description = 'Empty: no limit.'; }],
    ['what is bound in a ticket', d => { d.content_binding.fields.push('b'); }],
    ['the gates', d => { d.requiredGates = []; }],
    ['a key nobody knows, at any depth', d => { d.boundsSchema.fields.daily_max.boundType.grace = 3; }],
    ['a key nobody knows at the top, even if it is called like a harmless one below', d => { d.displayName = 'x'; }],
    ['a harmless name in the wrong place', d => { d.boundsSchema.fields.daily_max.name = 'x'; d.boundsSchema.name = 'y'; }],
    ['a field called like a harmless key', d => { d.scopeSchema.fields.displayName = { type: 'string' }; }],
    ['an added permission together with a restriction', d => { d.ttl.max = 999; d.boundsSchema.fields.access.required = false; }],
  ])('%s', (_w, f) => { expect(onlyAdds(BASE, changed(f))).toBe(false); });
});

describe('the published catalog', () => {
  const dir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', 'hap-profiles');
  const index = (JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { profiles: Record<string, string> }).profiles;
  const areas = new Map<string, Array<{ version: string; profile: object }>>();
  for (const [id, file] of Object.entries(index)) {
    const profile = JSON.parse(readFileSync(join(dir, file), 'utf8')) as object;
    if (validateProfile(profile as never).length > 0) continue; // no Authority Server signs it any more
    const [area, version] = id.split('/').pop()!.split('@');
    areas.set(area, [...(areas.get(area) ?? []), { version, profile }].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true })));
  }
  /** May `version` stand in, were it the newest the team has enabled? As teamVersion asks: against every version after it. */
  const standsIn = (area: string, version: string): boolean => {
    const list = areas.get(area)!;
    const i = list.findIndex(v => v.version === version);
    if (i < 1) throw new Error(`${area}@${version} is not an older signable version`);
    return list.slice(0, i).every(later => onlyAdds(list[i].profile, later.profile));
  };
  // Each of these has a hole that a later version closed (who may be written to, which contact type, open amounts, any area).
  it.each([['email', '0.9'], ['email', '0.8'], ['customers', '0.9'], ['charge', '0.6'], ['delegation', '0.3']])('%s@%s never stands in', (area, version) => {
    expect(standsIn(area, version)).toBe(false);
  });
  it('of all published versions only these may: the later one differs in its words, or lasts longer', () => {
    const may = [...areas].flatMap(([area, list]) => list.slice(1).filter(v => standsIn(area, v.version)).map(v => `${area}@${v.version}`));
    // delegation@0.6 is the newest itself until 0.7 is published. A version published later may take one away; adding one needs a look.
    expect(['delegation@0.6', 'purchase@0.7', 'reporting@0.3']).toEqual(expect.arrayContaining(may));
  });
});
