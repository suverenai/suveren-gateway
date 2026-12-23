import { describe, it, expect } from 'vitest';
import { buildMemberNameMap, buildPlainNameMap, buildFormsOf, namesFor, nameWithYou } from './member-names';

describe('buildMemberNameMap', () => {
  it('prefers name+email when both are known from the global user list', () => {
    const map = buildMemberNameMap([{ id: 'u1', name: 'Maria', email: 'a@x.com' }]);
    expect(map.get('u1')).toBe('Maria (a@x.com)');
  });

  it('also names a person by DID (v0.8 proposals name readers by DID)', () => {
    const m = buildMemberNameMap([{ id: 'u1', did: 'did:key:a', name: 'Anna', email: 'a@x.test' }]);
    expect(m.get('did:key:a')).toBe('Anna (a@x.test)');
  });

  it('falls back to just name, then just email, then the id', () => {
    expect(buildMemberNameMap([{ id: 'u1', name: 'Maria' }]).get('u1')).toBe('Maria');
    expect(buildMemberNameMap([{ id: 'u1', email: 'a@x.com' }]).get('u1')).toBe('a@x.com');
    expect(buildMemberNameMap([{ id: 'u1' }]).get('u1')).toBe('u1');
  });

  it('group members override the global list, keyed by userId OR id', () => {
    const map = buildMemberNameMap(
      [{ id: 'u1', name: 'Stale Name' }],
      [{ userId: 'u1', name: 'Maria', email: 'a@x.com' }],
    );
    expect(map.get('u1')).toBe('Maria (a@x.com)');
  });

  it('a group member missing both name and email leaves the global-list entry untouched', () => {
    const map = buildMemberNameMap(
      [{ id: 'u1', name: 'Maria', email: 'a@x.com' }],
      [{ userId: 'u1' }],
    );
    expect(map.get('u1')).toBe('Maria (a@x.com)');
  });

  it('a group member with no id-ish field at all is skipped, not crashed on', () => {
    expect(() => buildMemberNameMap([], [{ name: 'Nobody' }])).not.toThrow();
  });
});

describe('namesFor', () => {
  it('resolves every id through the map, falling back to the id itself', () => {
    const map = new Map([['u1', 'Maria']]);
    expect(namesFor(['u1', 'u2'], map)).toEqual(['Maria', 'u2']);
  });

  it('empty input yields empty output', () => {
    expect(namesFor([], new Map())).toEqual([]);
  });
});

describe('nameWithYou', () => {
  const map = new Map([['u1', 'Maria'], ['u2', 'Lisa']]);

  it('appends "(you)" for the current user', () => {
    expect(nameWithYou('u2', map, 'u2')).toBe('Lisa (you)');
  });

  it('does not append anything for someone else', () => {
    expect(nameWithYou('u1', map, 'u2')).toBe('Maria');
  });

  it('falls back to the raw id when unresolved, still appending "(you)" correctly', () => {
    expect(nameWithYou('u3', map, 'u3')).toBe('u3 (you)');
  });
});

describe('the names of a "Sent back to <Name>" sentence', () => {
  const users = [{ id: 'u1', did: 'did:key:a', name: 'Anna', email: 'a@x.test' }, { id: 'u2', email: 'b@x.test' }];
  it('is the plain name, by id and by DID, never "Name (email)"', () => {
    const m = buildPlainNameMap(users);
    expect(m.get('u1')).toBe('Anna');
    expect(m.get('did:key:a')).toBe('Anna');
  });
  it('a person without a name has none (the sentence then says it without a name)', () => {
    expect(buildPlainNameMap(users).get('u2')).toBeUndefined();
  });
  it('lists every form one person goes by, from either one', () => {
    const f = buildFormsOf(users);
    expect(f('did:key:a')).toEqual(['u1', 'did:key:a']);
    expect(f('u1')).toEqual(['u1', 'did:key:a']);
    expect(f('nobody')).toEqual(['nobody']);
    expect(f(undefined)).toEqual([]);
  });
});
