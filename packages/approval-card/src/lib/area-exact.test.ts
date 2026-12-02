import { describe, it, expect, afterEach } from 'vitest';
import { resolveAreaName, areaIconFor, setExactAreaNames, AREA_NOT_CHECKED } from './area';

afterEach(() => setExactAreaNames(false));
const catalog = [{ id: 'org/sales@0.4', name: 'Sales desk', version: '0.4' }] as never;

describe('a host that does not trust ticket profile ids (the phone)', () => {
  it('names an area only on a match of the FULL id; the same short id under another namespace gets the neutral label and icon', () => {
    setExactAreaNames(true);
    expect(resolveAreaName('org/sales@0.4', catalog)).toBe('Sales desk');
    expect(resolveAreaName('evil/sales@0.4', catalog)).toBe(AREA_NOT_CHECKED);
    expect(resolveAreaName('org/sales@0.5', catalog)).toBe(AREA_NOT_CHECKED);
    expect(areaIconFor('evil/sales@0.4', catalog)).toBe('unknown');
    expect(areaIconFor('org/sales@0.4', catalog)).not.toBe('unknown');
  });
  it('the gateway (default) keeps resolving by short id', () => {
    expect(resolveAreaName('evil/sales@0.4', catalog)).toBe('Sales desk');
  });
});
