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
