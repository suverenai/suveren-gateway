/**
 * The owner's text round of 29 Dec 2026 (temp/1.0/text-round-2026-12-31.md, every item its recommended wording): the
 * gateway page's texts, pinned verbatim so a later edit is deliberate.
 */
import { describe, it, expect } from 'vitest';
import { START_FROM_STARTER_LABEL, STARTER_UNCHANGED_HINT } from './intent-placeholder';
import { DURATION_TEXT } from '../components/DurationField';
import { AS_VERSIONS_BANNER } from '../components/AsVersionsBanner';
import { blockedView, reasonLead } from './blocked-view';
import { T } from './device-texts';
import type { DenialRecord } from './sp-client';

describe('item 14 (A + A): the sample-text button and hint', () => {
  it('verbatim', () => {
    expect(START_FROM_STARTER_LABEL).toBe('Start from this text');
    expect(STARTER_UNCHANGED_HINT).toBe('Change the text so it says what you want. It is signed as your words.');
  });
});

describe('item 15 (A for all four): duration', () => {
  it('15.1, 15.2, 15.3, 15.6 with "1 year" filled in by the page', () => {
    expect(DURATION_TEXT.longest('30 days')).toBe('Longest possible: 30 days.');
    expect(DURATION_TEXT.longest('1 year')).toBe('Longest possible: 1 year.');
    expect(DURATION_TEXT.tooLong('365 days', '30 days')).toBe('365 days is too long. This mandate can last at most 30 days. Choose 30 days or less.');
    expect(DURATION_TEXT.cut('365 days', '30 days')).toBe('365 days was asked for, but this mandate can last at most 30 days. It is set to 30 days. Change it if you want less.');
    expect(DURATION_TEXT.tooLongUnknown('365 days')).toBe('365 days is too long for this mandate. Choose a shorter duration.');
  });
});

describe('item 17 (B, A, B): the banner', () => {
  it('not confirmed yet, and they do not fit, each with the banner suffix', () => {
    expect(AS_VERSIONS_BANNER.unreachable).toBe('Checking that this gateway and its Authority Server fit together. Until then, nothing can be given, approved or changed. This usually takes a minute. You can still end a mandate or reject a request.');
    expect(AS_VERSIONS_BANNER.incompatible).toBe('This gateway and its Authority Server do not fit together: they speak different protocol versions. Nothing can be given, approved or changed until one of them is updated. The gateway checks again every 10 minutes. You can still end a mandate or reject a request.');
  });
});

describe('item 19.2 (A): too many approval requests on the Blocked page', () => {
  const rec = { ts: 0, tool: 'mail__send_message', integrationId: 'mail', kind: 'check', code: 'PROPOSAL_RATE_LIMITED', who: 'gateway', detail: 'The AI asked for too many approvals under this mandate: more than 20 in 10 minutes. The gateway refused the rest.' } as unknown as DenialRecord;
  it('heading and advice, never the check words', () => {
    const v = blockedView(rec);
    expect(reasonLead(rec)).toBe('Stopped: too many approval requests');
    expect(v.title).toBe('Stopped: too many approval requests');
    expect(v.whatYouCanDo).toBe('Nothing was asked. If you expected this many, wait or raise it with the AI.');
    expect(v.sentence).toBe('The AI asked for too many approvals under this mandate: more than 20 in 10 minutes. The gateway refused the rest.');
  });
  it('another failed check keeps its own words', () => {
    const other = { ...rec, code: 'VIES_INVALID' } as DenialRecord;
    expect(reasonLead(other)).toBe('A check failed:');
  });
});

describe('item 23 (A): Touch ID not offered in this browser', () => {
  it('verbatim (macOS words)', () => {
    expect(T.unlockTouchNotHere).toBe('Touch ID is not offered in this browser yet. To use it here, type your unlock password once, or run `suveren-gateway open` in a terminal.');
  });
});
