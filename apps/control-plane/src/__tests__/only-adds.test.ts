/** When may an older version of a profile stand in for a newer one that waits for the team's admin? (lib/only-adds.ts) */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateProfile } from '@hap/core';
import { onlyAdds, restrictions } from '../lib/only-adds';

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
    ['a further choice of a switch and of a scope field', d => { d.boundsSchema.fields.access.boundType.values = ['all', 'some', 'none']; d.scopeSchema.fields.place.enum.push('roof'); }],
    ['a higher maximum', d => { d.boundsSchema.fields.daily_max.maximum = 11; }],
    ['a field\'s display name', d => { d.boundsSchema.fields.daily_max.displayName = 'Each day'; }],
  ])('%s', (_w, f) => { expect(restrictions(BASE, changed(f))).toEqual([]); });
});

describe('everything else counts as restricting', () => {
  it.each<[string, (d: Draft) => void, string]>([
    ['a shorter maximum duration', d => { d.ttl.max = 599; }, 'ttl.max'],
    ['another default duration', d => { d.ttl.default = 120; }, 'ttl.default'],
    ['a maximum that is no number', d => { d.ttl.max = '601'; }, 'ttl.max'],
    ['a choice gone', d => { d.scopeSchema.fields.place.enum = ['bed']; }, 'scopeSchema.fields.place.enum'],
    ['a choice swapped for another', d => { d.scopeSchema.fields.place.enum = ['bed', 'roof', 'wall']; }, 'scopeSchema.fields.place.enum'],
    ['the choices in another order (a switch is ordered by what it allows)', d => { d.boundsSchema.fields.access.boundType.values = ['none', 'all', 'some']; }, 'boundsSchema.fields.access.boundType.values'],
    ['the list of choices gone altogether', d => { delete d.scopeSchema.fields.place.enum; }, 'scopeSchema.fields.place.enum'],
    ['a lower maximum', d => { d.boundsSchema.fields.daily_max.maximum = 9; }, 'boundsSchema.fields.daily_max.maximum'],
    ['a maximum that is new', d => { d.scopeSchema.fields.place.maximum = 9; }, 'scopeSchema.fields.place.maximum'],
    ['a field now required', d => { d.boundsSchema.fields.daily_max.required = true; }, 'boundsSchema.fields.daily_max.required'],
    ['a field no longer required', d => { d.boundsSchema.fields.access.required = false; }, 'boundsSchema.fields.access.required'],
    ['a default', d => { d.boundsSchema.fields.daily_max.default = 0; }, 'boundsSchema.fields.daily_max.default'],
    ['a new field, required or not', d => { d.boundsSchema.fields.weekly_max = { type: 'number' }; }, 'boundsSchema.fields.weekly_max'],
    ['a limit gone', d => { delete d.boundsSchema.fields.daily_max; }, 'boundsSchema.fields.daily_max'],
    ['a limit that applies to other actions', d => { d.boundsSchema.fields.daily_max.appliesTo.push('cut'); }, 'boundsSchema.fields.daily_max.appliesTo'],
    ['a further action type', d => { d.boundsSchema.actionTypes.push('cut'); }, 'boundsSchema.actionTypes'],
    ['a scope field needed for an action', d => { d.scopeSchema.fields.place.constraint.requiredFor.push('cut'); }, 'scopeSchema.fields.place.constraint.requiredFor'],
    ['an "at least one of" rule', d => { d.scopeSchema.atLeastOne = [{ fields: ['place'] }]; }, 'scopeSchema.atLeastOne'],
    ['another meaning of an empty value, said only in words', d => { d.boundsSchema.fields.daily_max.description = 'Empty: no limit.'; }, 'boundsSchema.fields.daily_max.description'],
    ['what is bound in a ticket', d => { d.content_binding.fields.push('b'); }, 'content_binding.fields'],
    ['the gates', d => { d.requiredGates = []; }, 'requiredGates'],
    ['a key nobody knows, at any depth', d => { d.boundsSchema.fields.daily_max.boundType.grace = 3; }, 'boundsSchema.fields.daily_max.boundType.grace'],
    ['a key nobody knows at the top, even if it is called like a harmless one below', d => { d.displayName = 'x'; }, 'displayName'],
    ['a harmless name in the wrong place', d => { d.boundsSchema.fields.daily_max.name = 'x'; d.boundsSchema.name = 'y'; }, 'boundsSchema.fields.daily_max.name'],
    ['a field called like a harmless key', d => { d.scopeSchema.fields.displayName = { type: 'string' }; }, 'scopeSchema.fields.displayName'],
    ['an added permission together with a restriction', d => { d.ttl.max = 999; d.boundsSchema.fields.access.required = false; }, 'boundsSchema.fields.access.required'],
  ])('%s', (_w, f, where) => {
    expect(onlyAdds(BASE, changed(f))).toBe(false);
    expect(restrictions(BASE, changed(f))).toContain(where);
  });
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
  it.each([['purchase', '0.7'], ['reporting', '0.3']])('%s@%s may: the later version only has another name', (area, version) => {
    expect(standsIn(area, version)).toBe(true);
  });
});
