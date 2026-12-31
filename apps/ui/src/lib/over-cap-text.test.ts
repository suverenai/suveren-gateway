import { describe, it, expect } from 'vitest';
import { overCapText, aboveCapAutomatic } from './over-cap-text';

const base = { anyCap: true, approvalCapText: '100 EUR', otherApprovers: ['Ben'], allApprovers: 'Ben', approvals: 1 };
const within = 'Within-cap actions run per the mode you chose above.';

describe('overCapText: what is true per mode x cap', () => {
  it('automatic + cap: only the approver decides above the cap; the person giving is not named', () => {
    const t = overCapText({ ...base, mode: 'automatic' });
    expect(t.bottomNote).toBe(`Above 100 EUR, Ben must approve each action before it runs. ${within}`);
    expect(t.subLine).toBe('Within-cap actions run per the mode you choose above. Above 100 EUR, Ben must approve each action before it runs.');
    expect(t.bottomNote + t.subLine).not.toMatch(/you and|regardless/i);
  });
  it('automatic + cap, several approvers: the count and the names as the page names them (DRAFT)', () => {
    expect(aboveCapAutomatic('100 EUR', ['Ben', 'Carla'], 2)).toBe('Above 100 EUR, 2 of Ben, Carla must approve each action before it runs.');
    expect(overCapText({ ...base, mode: 'automatic', otherApprovers: ['Ben', 'Carla'], approvals: 1 }).bottomNote).toMatch(/^Above 100 EUR, 1 of Ben, Carla must approve/);
  });
  it('review + cap: the person decides every action, above the cap the approvers too; no "regardless of your mode"', () => {
    const t = overCapText({ ...base, mode: 'review' });
    expect(t.bottomNote).toBe(`Over-cap actions will be reviewed by you and Ben. ${within}`);
    expect(t.subLine).toBe('Within-cap actions run per the mode you choose above. Over-cap actions will require approval from you and Ben.');
  });
  it('review + cap, several approvers: the person and the count of the others (the giver is never counted twice)', () => {
    expect(overCapText({ ...base, mode: 'review', otherApprovers: ['Ben', 'Carla'], approvals: 2 }).bottomNote).toMatch(/^Over-cap actions will be reviewed by you and 2 of Ben, Carla\./);
  });
  it('no cap, either mode: the approvers gate nothing', () => {
    for (const mode of ['automatic', 'review'] as const) {
      const t = overCapText({ ...base, mode, anyCap: false, approvalCapText: null });
      expect(t.bottomNote).toContain("won't gate any action");
      expect(t.subLine).toContain("won't gate any action");
      expect(t.bottomNote).not.toMatch(/Above|Over-cap/);
    }
  });
  it('only hard caps (nothing an approver clears): no sentence about approving, in either mode', () => {
    for (const mode of ['automatic', 'review'] as const) {
      expect(overCapText({ ...base, mode, approvalCapText: null })).toEqual({ subLine: '', bottomNote: '' });
    }
  });
  it('fewer other approvers than approvals (every cap is hard, rule 5) or the giver is the only approver: silent, never false', () => {
    for (const mode of ['automatic', 'review'] as const) {
      expect(overCapText({ ...base, mode, otherApprovers: ['Ben'], approvals: 2 })).toEqual({ subLine: '', bottomNote: '' });
      expect(overCapText({ ...base, mode, otherApprovers: ['Ben', 'Carla'], approvals: 3 })).toEqual({ subLine: '', bottomNote: '' });
      expect(overCapText({ ...base, mode, otherApprovers: [], allApprovers: 'Anna' })).toEqual({ subLine: '', bottomNote: '' });
    }
  });
  it('the amount comes from the data, not from a field or profile name', () => {
    expect(overCapText({ ...base, mode: 'automatic', approvalCapText: '€2,500' }).bottomNote).toMatch(/^Above €2,500, Ben must/);
  });
});
