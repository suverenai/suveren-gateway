/** The reasons the control plane gives the MCP server (session-reasons.ts): the AI's notice depends on them being true. */
import { describe, it, expect } from 'vitest';
import { discardReason, signInFailedReason } from '../lib/session-reasons';

const vault = (unlocked: boolean, reason: string | null) => ({ isUnlocked: () => unlocked, getLockedReason: () => reason }) as never;

describe('signInFailedReason', () => {
  it('reconnecting only while it can pass by itself', () => {
    for (const code of ['as_unreachable', 'as_error', 'rate_limited', 'mcp_handoff_failed', 'rekey_incomplete']) expect(signInFailedReason({ code })).toBe('reconnecting');
  });
  it('device-refused for a refusal or a sign-in that cannot work', () => {
    for (const code of ['signin_refused', 'chain_invalid', 'head_mismatch', 'device_removed', 'key_mismatch', 'key_missing', 'as_url_mismatch', 'aud_mismatch', 'as_answer_invalid']) {
      expect(signInFailedReason({ code })).toBe('device-refused');
    }
  });
  it('reconnecting whenever the sign-in itself says the failure passes (an outage at the key challenge: as_unverified)', () => {
    expect(signInFailedReason({ code: 'as_unverified', transient: true })).toBe('reconnecting');
    expect(signInFailedReason({ code: 'as_answer_invalid', transient: true })).toBe('reconnecting');
  });
  it('device-alarm when this gateway does not trust the chain the Authority Server showed (rolled back, forked)', () => {
    for (const code of ['chain_rollback', 'chain_fork']) expect(signInFailedReason({ code })).toBe('device-alarm');
  });
});

describe('discardReason', () => {
  it('vault open: reconnecting', () => { expect(discardReason(vault(true, null))).toBe('reconnecting'); });
  it('a Logout during the sign-in (locked, no recorded reason): locked, not expired', () => { expect(discardReason(vault(false, null))).toBe('locked'); });
  it('a mismatch lock keeps its own reason', () => {
    for (const r of ['as-key-mismatch', 'as-tls-mismatch', 'as-url-changed', 'managed-wrong-team']) expect(discardReason(vault(false, r))).toBe(r);
  });
  it('an ended session or an unfinished re-key: no reason (the MCP server says expired)', () => {
    expect(discardReason(vault(false, 'expired'))).toBeUndefined();
    expect(discardReason(vault(false, 'rekey-incomplete'))).toBeUndefined();
  });
});
