import { describe, it, expect, afterEach } from 'vitest';
import { resolveAreaName, areaIconFor, setExactAreaNames, noteCheckedCatalog, AREA_NOT_CHECKED } from './area';
import { profileDisplayName } from './profile-display';
import { actionLabel, profileVersionLabel } from './receipt-summary';

afterEach(() => { setExactAreaNames(false); noteCheckedCatalog([]); });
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

describe('names built from a profile id without a name of its own (action label, version label, badge, covered-by)', () => {
  const receipt = { action: 'email__send_message', profileId: 'evil/sales@0.4', actionType: 'send' } as never;
  it('the phone names them from the checked catalog only; an id it did not check gets the neutral label and no version', () => {
    setExactAreaNames(true);
    noteCheckedCatalog(catalog);
    expect(profileDisplayName('evil/sales@0.4')).toBe(AREA_NOT_CHECKED);
    expect(actionLabel(receipt, [])).toBe(`${AREA_NOT_CHECKED} · send`);
    expect(profileVersionLabel('evil/sales@0.4')).toBe(AREA_NOT_CHECKED);
    expect(profileDisplayName('org/sales@0.4')).toBe('Sales desk');
    expect(profileVersionLabel('org/sales@0.4')).toBe('Sales desk@0.4');
    expect(profileDisplayName('evil/sales@0.4', 'A name the caller checked')).toBe('A name the caller checked');
  });
  it('before the catalog has loaded nothing is named from the id', () => {
    setExactAreaNames(true);
    expect(profileDisplayName('org/sales@0.4')).toBe(AREA_NOT_CHECKED);
  });
  it('the gateway is unchanged', () => {
    expect(profileDisplayName('evil/sales@0.4')).toBe('Sales');
    expect(actionLabel(receipt, [])).toBe('Sales · send');
    expect(profileVersionLabel('evil/sales@0.4')).toBe('Sales@0.4');
  });
});
