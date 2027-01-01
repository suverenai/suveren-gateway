/**
 * The independent review of the text round (2027-01-01): sentences that were untrue against the code, pinned here.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cannotReadLine } from './ApprovalBody';
import { DashboardPasskeyCard, PASSKEY_TEXT } from './DashboardPasskeyCard';
import { ownerStillApprovesLine, colleagueApprovedOwnerOpen, ownerDecisionOpen } from '../lib/approval-flow';
import { readerCodeKind, READER_ALARM_CODES, S8 } from '../proposal-readers';
import { COMMITMENT_REVIEW_ABOVE_LIMIT } from '../lib/commitment-words';

describe('who cannot read a request: the card claims no cause and promises nothing', () => {
  it('one line, true for an alarm, an outage and no device yet', () => {
    expect(cannotReadLine(['Ben', 'Carla'])).toBe('Ben, Carla cannot read this request. It could not be shared with them when it was made.');
    expect(cannotReadLine(['Ben'])).not.toMatch(/automatically|once they|yet/);
  });
  it('every gateway alarm code reads as an alarm (chain_missing and not_a_team_member were outages here)', () => {
    for (const c of READER_ALARM_CODES) expect(readerCodeKind(c), c).toBe('alarm');
    expect(readerCodeKind('as_unreachable')).toBe('outage');
    expect(readerCodeKind('no_active_device')).toBe('no_device');
    expect(readerCodeKind('something_new')).toBe('outage');
    expect(S8.alarmTitle).toBeTruthy();
  });
});

describe('a colleague approved, and a Review mandate\'s owner still approves', () => {
  it('says so, never "nothing more is needed"', () => {
    expect(ownerStillApprovesLine('Anna')).toBe('You approved this request. It runs only after Anna approves it too.');
    expect(ownerStillApprovesLine(null)).toBe('You approved this request. It runs only after the owner approves it too.');
    expect(ownerStillApprovesLine('  ')).toBe('You approved this request. It runs only after the owner approves it too.');
  });
  it('only while the owner\'s own decision is open and no colleague is left to approve', () => {
    const open = { pendingDomains: ['owner'], committedBy: {} };
    const done = { pendingDomains: ['owner'], committedBy: { owner: { userId: 'u', at: 1 } } };
    expect(ownerDecisionOpen(open)).toBe(true);
    expect(ownerDecisionOpen(done)).toBe(false);
    expect(ownerDecisionOpen({})).toBe(false);
    expect(colleagueApprovedOwnerOpen(open, 'Anna', 0)).toEqual({ detail: ownerStillApprovesLine('Anna') });
    expect(colleagueApprovedOwnerOpen(open, 'Anna', undefined)).toEqual({ detail: ownerStillApprovesLine('Anna') });
    expect(colleagueApprovedOwnerOpen(open, 'Anna', 1)).toBeNull();
    expect(colleagueApprovedOwnerOpen(done, 'Anna', 0)).toBeNull();
    expect(colleagueApprovedOwnerOpen({ pendingDomains: [], committedBy: {} }, 'Anna', 0)).toBeNull();
  });
});

describe('the dashboard passkey card\'s wait line says what the person does', () => {
  const noop = () => {};
  const request = { code: '482913', email: 'owner@dev.local', credentialAt: 1_800_000_000, expiresAt: 1_800_000_600 };
  const html = (p: { byPassword?: boolean; byHello?: boolean; waitingLabel?: string }) =>
    renderToStaticMarkup(<DashboardPasskeyCard request={request} view={{ s: 'touch' }} canApprove onApprove={noop} onCancel={noop} onClose={noop} {...p} />);
  it('Windows Hello: confirm in its window; a typed password: signing; the host\'s own line wins', () => {
    expect(html({ byPassword: true, byHello: true })).toContain(PASSKEY_TEXT.waitingHello);
    expect(PASSKEY_TEXT.waitingHello).toBe('Confirm in the Windows Hello window…');
    expect(html({ byPassword: true })).toContain(PASSKEY_TEXT.waitingPassword);
    expect(html({ waitingLabel: 'Waiting for your screen lock…' })).toContain('Waiting for your screen lock…');
    expect(html({ waitingLabel: 'Waiting for your screen lock…' })).not.toContain(PASSKEY_TEXT.waiting);
  });
});

describe('one word for one thing', () => {
  it('the mode above the cap is titled with "cap", as its text says', () => {
    expect(COMMITMENT_REVIEW_ABOVE_LIMIT.title).toBe('Review above the cap');
    expect(COMMITMENT_REVIEW_ABOVE_LIMIT.text).toContain('cap');
  });
});

describe('a limit above a hard cap: one true sentence per kind of limit', () => {
  it('a number', async () => {
    const { S13 } = await import('../mandate-screens/texts');
    expect(S13.giveLimitAboveHardCap('Amount', '101 EUR', '100 EUR')).toBe('Amount is 101 EUR, above your team\'s cap of 100 EUR. Nobody can approve more than that cap. Lower Amount to 100 EUR or less to give this mandate.');
  });
  it('a choice: the allowed choices, never "or less"', async () => {
    const { S13 } = await import('../mandate-screens/texts');
    expect(S13.giveLimitAboveHardCap('Read access', 'Unlimited', 'None', { allowed: ['None'] })).toBe('Read access is Unlimited. Your team allows at most None, and nobody can approve more. Set Read access to None to give this mandate.');
    expect(S13.giveLimitAboveHardCap('Read access', 'Unlimited', 'Recent', { allowed: ['Recent', 'None'] })).toContain('Set Read access to Recent or None to give this mandate.');
  });
  it('a limit not listed on the page: says why it is not listed and the step that fixes it', async () => {
    const { S13 } = await import('../mandate-screens/texts');
    expect(S13.giveLimitAboveHardCap('Test loads per day', '9', '2', { hiddenStep: 1 })).toBe('Test loads per day is 9. Your team allows at most 2, and nobody can approve more. This limit is not on this page because only test-data tools use it. Open step 1, which sets it to 2. Then give this mandate.');
  });
});

describe('no device signed the mandate: true about what runs, no End (ending needs a grant of this chain)', () => {
  it('computer: Give again only; phone: the words only', async () => {
    const { HeldBackCard, S13 } = await import('../mandate-screens');
    const m = { mandateId: 'm1', profileName: 'Records', title: 'Notes', ownerName: null, ownerIsYou: true, reason: 'touch_missing' as const, adminName: null };
    const pc = renderToStaticMarkup(<HeldBackCard mandate={m} onGiveAgain={() => {}} onEnd={() => {}} />);
    expect(pc).toContain('None of your devices signed this mandate, so nothing can run under it. Give it again if you want your AI to use it.');
    expect(pc).toContain('data-testid="held-give-again"');
    expect(pc).not.toContain('data-testid="held-end"');
    expect(pc).not.toMatch(/end it/i);
    const phone = renderToStaticMarkup(<HeldBackCard mandate={m} host="phone" />);
    expect(phone).toContain(S13.heldTouchMissing);
    expect(phone).not.toMatch(/end it/i);
  });
});
