import { describe, it, expect } from 'vitest';
import { overCapText, aboveCapAutomatic, whoMust, joinNames, shortApproverNames, noApproverCanClear, hardCapSentence } from './over-cap-text';

const base = { anyCap: true, approvalCapText: '100 EUR', allCapsText: '100 EUR', otherApprovers: ['Ben'], approvals: 1 };

describe('overCapText: what is true per mode x cap', () => {
  it('automatic + cap: only the approver decides above the cap; the person giving is not named (owner wording b)', () => {
    const t = overCapText({ ...base, mode: 'automatic' });
    expect(t.bottomNote).toBe('Above 100 EUR, Ben must approve each action before it runs.');
    expect(t.subLine).toBe(t.bottomNote);
    expect(t.bottomNote + t.subLine).not.toMatch(/you and|regardless|you approve/i);
  });
  it('automatic + cap, several approvers: a plain list with "or", "both", "all" or the count', () => {
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla'], 1)).toBe('Above 100 EUR, Ben or Carla must approve each action before it runs.');
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla'], 2)).toBe('Above 100 EUR, Ben and Carla must both approve each action before it runs.');
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla', 'Dan'], 2)).toBe('Above 100 EUR, two of Ben, Carla and Dan must approve each action before it runs.');
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla', 'Dan'], 3)).toBe('Above 100 EUR, Ben, Carla and Dan must all approve each action before it runs.');
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla', 'Dan'], 1)).toBe('Above 100 EUR, Ben, Carla or Dan must approve each action before it runs.');
    expect(overCapText({ ...base, mode: 'automatic', otherApprovers: ['Ben', 'Carla'], approvals: 1 }).bottomNote).toBe('Above 100 EUR, Ben or Carla must approve each action before it runs.');
  });
  it('several approval caps: "when an action goes over a cap (…)", never a list that reads as "and"', () => {
    expect(overCapText({ ...base, mode: 'automatic', approvalCapText: 'Amount 100 EUR, Daily total 500 EUR', approvalCapForm: 'several' }).bottomNote)
      .toBe('When an action goes over a cap (Amount 100 EUR, Daily total 500 EUR), Ben must approve it before it runs.');
    expect(overCapText({ ...base, mode: 'review', approvalCapText: 'Amount 100 EUR, Daily total 500 EUR', approvalCapForm: 'several' }).bottomNote)
      .toBe('You approve each action before it runs. When it goes over a cap (Amount 100 EUR, Daily total 500 EUR), Ben must approve it too.');
  });
  it('review + cap: the person decides every action, above the cap the approvers too; no "regardless of your mode"', () => {
    const t = overCapText({ ...base, mode: 'review' });
    expect(t.bottomNote).toBe('You approve each action before it runs. Above 100 EUR, Ben must approve it too.');
    expect(t.subLine).toBe(t.bottomNote);
    expect(t.bottomNote).not.toMatch(/regardless|per the mode|over-cap/i);
  });
  it('review + cap, several approvers: the others only (the giver is never counted twice)', () => {
    expect(overCapText({ ...base, mode: 'review', otherApprovers: ['Ben', 'Carla'], approvals: 2 }).bottomNote)
      .toBe('You approve each action before it runs. Above 100 EUR, Ben and Carla must both approve it too.');
  });
  it('no cap, either mode: the approvers read the intent and approve nothing', () => {
    for (const mode of ['automatic', 'review'] as const) {
      const t = overCapText({ ...base, mode, anyCap: false, approvalCapText: null, allCapsText: null, otherApprovers: ['Ben', 'Carla'] });
      expect(t.bottomNote).toBe('The team set no caps, so no action needs approval from Ben and Carla. They can read your intent.');
      expect(t.subLine).toBe(t.bottomNote);
    }
    expect(overCapText({ ...base, mode: 'review', anyCap: false, approvalCapText: null, allCapsText: null, otherApprovers: [] })).toEqual({ subLine: '', bottomNote: '' });
  });
  it('one cap that counts over time: labelled, never "each action above 500 EUR"', () => {
    expect(overCapText({ ...base, mode: 'automatic', approvalCapText: 'Daily total 500 EUR', approvalCapForm: 'one' }).bottomNote)
      .toBe('When an action goes over the cap (Daily total 500 EUR), Ben must approve it before it runs.');
    expect(overCapText({ ...base, mode: 'review', approvalCapText: 'Daily total 500 EUR', approvalCapForm: 'one' }).bottomNote)
      .toBe('You approve each action before it runs. When it goes over the cap (Daily total 500 EUR), Ben must approve it too.');
  });
  it('only hard caps (nothing an approver clears): the action above is refused, said before giving; under Review the person still approves each action', () => {
    expect(overCapText({ ...base, mode: 'automatic', approvalCapText: null }).bottomNote).toBe('If an action breaks a cap (100 EUR), it is refused. Nobody can approve it.');
    expect(overCapText({ ...base, mode: 'review', approvalCapText: null }).bottomNote).toBe('You approve each action before it runs. If an action breaks a cap (100 EUR), it is refused. Nobody can approve it.');
  });
  it('fewer other approvers than approvals (every cap is hard, rule 5) or the giver is the only approver: refused, never a false approver', () => {
    const refused = 'If an action breaks a cap (100 EUR), it is refused. Nobody can approve it.';
    for (const mode of ['automatic', 'review'] as const) {
      expect(overCapText({ ...base, mode, otherApprovers: ['Ben'], approvals: 2 }).bottomNote).toContain(refused);
      expect(overCapText({ ...base, mode, otherApprovers: ['Ben', 'Carla'], approvals: 3 }).bottomNote).toContain(refused);
      expect(overCapText({ ...base, mode, otherApprovers: [] }).bottomNote).toContain(refused);
      expect(overCapText({ ...base, mode, otherApprovers: [] }).bottomNote).not.toMatch(/must approve/);
    }
  });
  it('mixed caps: the approval cap and its approver, then every cap nobody can approve past, named as refused', () => {
    expect(overCapText({ ...base, mode: 'automatic', hardCapsText: 'Daily total 500 EUR', hardCapCount: 1 }).bottomNote)
      .toBe('Above 100 EUR, Ben must approve each action before it runs. If an action breaks the other cap (Daily total 500 EUR), it is refused. Nobody can approve it.');
    expect(overCapText({ ...base, mode: 'review', hardCapsText: 'Daily total 500 EUR, Reads 10', hardCapCount: 2 }).bottomNote)
      .toBe('You approve each action before it runs. Above 100 EUR, Ben must approve it too. If an action breaks one of the other caps (Daily total 500 EUR, Reads 10), it is refused. Nobody can approve it.');
    expect(hardCapSentence('X 1', 1)).toBe('If an action breaks the other cap (X 1), it is refused. Nobody can approve it.');
  });
  it('noApproverCanClear: true exactly where the Authority Server refuses above the cap', () => {
    expect(noApproverCanClear({ ...base })).toBe(false);
    expect(noApproverCanClear({ ...base, approvalCapText: null })).toBe(true);
    expect(noApproverCanClear({ ...base, otherApprovers: [] })).toBe(true);
    expect(noApproverCanClear({ ...base, approvals: 2 })).toBe(true);
    expect(noApproverCanClear({ ...base, anyCap: false, approvalCapText: null })).toBe(false);
  });
  it('the amount comes from the data, not from a field or profile name', () => {
    expect(overCapText({ ...base, mode: 'automatic', approvalCapText: '€2,500' }).bottomNote).toMatch(/^Above €2,500, Ben must/);
  });
});

describe('names in the sentences', () => {
  it('joins with "and" / "or"', () => {
    expect(joinNames(['Ben'], 'and')).toBe('Ben');
    expect(joinNames(['Ben', 'Carla', 'Dan'], 'or')).toBe('Ben, Carla or Dan');
    expect(whoMust(['Ben', 'Carla', 'Dan', 'Eva'], 11)).toBe('Ben, Carla, Dan and Eva must all');
  });
  it('the bare name, unless two approvers share it', () => {
    expect(shortApproverNames([{ name: 'Ben', label: 'Ben (ben@x.at)' }, { name: 'Carla', label: 'Carla (c@x.at)' }])).toEqual(['Ben', 'Carla']);
    expect(shortApproverNames([{ name: 'Ben', label: 'Ben (ben@x.at)' }, { name: 'Ben', label: 'Ben (b2@x.at)' }, { label: 'u_3' }])).toEqual(['Ben (ben@x.at)', 'Ben (b2@x.at)', 'u_3']);
  });
});
