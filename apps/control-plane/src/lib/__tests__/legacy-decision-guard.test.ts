import { describe, it, expect } from 'vitest';
import { legacyDecisionRefused, legacyDecisionNeedsBody, isLegacyDecisionPath } from '../legacy-decision-guard';

describe('the legacy approval routes with a device chain', () => {
  it('approve, and a resolve that is not an explicit reject, are refused while a chain is stored or cannot be read', () => {
    for (const chain of ['present', 'unreadable'] as const) {
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/approve', chain)).toBe(true);
      expect(legacyDecisionRefused('post', '/api/proposals/p1/resolve', chain)).toBe(true); // no body read: refused
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/resolve', chain, { action: 'commit' })).toBe(true);
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/resolve', chain, {})).toBe(true);
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/resolve', chain, null)).toBe(true);
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/resolve', chain, { action: 'reject', outcome: 'change_needed' })).toBe(false);
    }
  });
  it('only a resolve needs its body read', () => {
    expect(legacyDecisionNeedsBody('POST', '/api/proposals/p1/resolve', 'present')).toBe(true);
    expect(legacyDecisionNeedsBody('POST', '/api/proposals/p1/approve', 'present')).toBe(false);
    expect(legacyDecisionNeedsBody('POST', '/api/proposals/p1/resolve', 'none')).toBe(false);
  });
  it('they pass without a chain, and reject, withdraw and reads are never touched', () => {
    expect(legacyDecisionRefused('POST', '/api/proposals/p1/approve', 'none')).toBe(false);
    for (const chain of ['present', 'unreadable'] as const) {
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/reject', chain)).toBe(false);
      expect(legacyDecisionRefused('POST', '/api/proposals/p1/withdraw', chain)).toBe(false);
      expect(legacyDecisionRefused('GET', '/api/proposals/p1/approve', chain)).toBe(false);
      expect(legacyDecisionRefused('GET', '/api/proposals/p1', chain)).toBe(false);
    }
  });
  it('another way of writing the same path does not get round it', () => {
    for (const p of ['/api/proposals/p1/approve/', '/api//proposals/p1/approve', '/API/Proposals/p1/Approve', '/api/proposals/p1/approve?x=1', '/api/proposals/p1/resolve#f', '/api%2Fproposals/p1/approve', '/api/proposals/%70%31/approve']) {
      expect(isLegacyDecisionPath(p), p).toBe(true);
    }
  });
});
