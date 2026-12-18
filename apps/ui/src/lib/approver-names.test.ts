import { describe, it, expect } from 'vitest';
import { knownNames } from './approver-names';

describe('approver names for a refusal', () => {
  it('names the approvers it knows, in order, and leaves out raw ids', () => {
    const map = new Map([['u1', 'Lisa (lisa@x.at)'], ['u3', 'Tom']]);
    expect(knownNames(['u3', 'u2', 'u1'], map)).toEqual(['Tom', 'Lisa (lisa@x.at)']);
    expect(knownNames(['u9'], map)).toEqual([]);
  });
});
