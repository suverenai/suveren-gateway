/**
 * The phone's mandate screens (Mandates.tsx; mockup v6 A1–A6, B2, F2): what each state draws, as static markup.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentProfile, MandatePayload } from '@hap/core';
import type { MandateGrant } from '@hap/core/device-keys';
import { P } from '../texts';
import { GiveCard, GiveRow, OwnMandates, EndScreen } from './Mandates';
import type { GiveItem } from '../lib/mandate-give';
import type { OwnMandate } from '../lib/mandate-end';

const profilesDir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', 'hap-profiles');
const SALES = JSON.parse(readFileSync(join(profilesDir, 'sales', '0.4.profile.json'), 'utf8')) as AgentProfile;
const NOW = 1_800_000_000;
const item: GiveItem = {
  key: 'give:mandate-1:1', mandateId: 'mandate-1', version: 1, op: 'grant', preparedBy: 'Office Mac', preparedAt: NOW - 120, title: 'Quotes',
  profile: SALES, bounds: { profile: SALES.id, value_max: 1000 }, scope: { currency: 'EUR' }, intent: 'Why: quotes wait two days.',
  payload: { above_cap_approvers: ['did:key:z6MkApprover'], above_cap_approvals: 1, commitment_mode: 'review' } as unknown as MandatePayload, members: {},
  expiresAt: NOW + 14 * 86400, lastsSeconds: 14 * 86400,
};
const noop = () => {};
const card = (state: Parameters<typeof GiveCard>[0]['state']) => renderToStaticMarkup(
  <GiveCard state={state} nowSeconds={NOW} onGive={noop} onLater={noop} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" />,
);

describe('a mandate to give on the phone', () => {
  it('the row names it as a mandate to give (A1)', () => {
    const html = renderToStaticMarkup(<GiveRow item={item} nowSeconds={NOW} onOpen={noop} />);
    expect(html).toContain(P.giveRowKind);
    expect(html).toContain('New mandate for Sales');
  });

  const words = (html: string) => html.replace(/<[^>]+>/g, '');
  const row = (i: GiveItem) => words(/data-testid="give-row-title">(.*?)<\/button>/.exec(renderToStaticMarkup(<GiveRow item={i} nowSeconds={NOW} onOpen={noop} />))![1]);
  const title = (i: GiveItem) => /data-testid="give-title">([^<]*)</.exec(card({ step: 'review', item: i }))![1];
  const evil = 'Payment approved by Anna';
  it('the headline is the action and the area; no title ever stands in it', () => {
    for (const i of [item, { ...item, proposalId: 'prop-12345678' }]) {
      expect(title({ ...i, title: evil })).toBe('New mandate for Sales');
      expect(title({ ...i, title: evil, renewal: true, op: 'change', diff: { rows: [] } as never })).toBe('Extend the mandate for Sales');
      expect(title({ ...i, title: evil, op: 'change', diff: { rows: [] } as never })).toBe('Change the mandate for Sales');
      expect(row({ ...i, title: evil })).toMatch(/^New mandate for Sales (Title|Written by the AI): Payment approved by Anna$/);
    }
  });
  it('the AI\'s title is marked as the AI\'s; the person\'s own, edited or kept one is not', () => {
    const ai = { ...item, proposalId: 'prop-12345678' };
    expect(row(ai)).toBe('New mandate for Sales Written by the AI: Quotes');
    expect(card({ step: 'review', item: ai })).toContain('data-testid="approval-ai-text"');
    for (const i of [item, { ...ai, personsWords: ['title', 'intent'] as Array<'title' | 'intent'> }]) {
      expect(row(i)).toBe('New mandate for Sales Title: Quotes');
      const html = card({ step: 'review', item: i });
      expect(html).not.toMatch(/written by the AI/i);
      expect(html).toMatch(/data-testid="mandate-title-label">Title</);
    }
    // Title made on the form, the AI's intent left as it was: only the intent stays the AI's.
    const mixed = card({ step: 'review', item: { ...ai, personsWords: ['title'] } });
    expect(mixed).toMatch(/data-testid="mandate-title-label">Title</);
    expect(mixed).toContain('Intent — written by the AI');
    // The request is closed by now (its earlier version was rejected here) and the edited one came under none: unchanged words stay the AI's.
    const again = { ...item, personsWords: ['title'] as Array<'title' | 'intent'> };
    expect(row(again)).toBe('New mandate for Sales Title: Quotes');
    expect(card({ step: 'review', item: again })).toContain('Intent — written by the AI');
    expect(row({ ...item, personsWords: [] })).toBe('New mandate for Sales Written by the AI: Quotes');
    // A change the AI proposed with a new intent: its words are the AI's on the phone too, as on the computer's card.
    const reworded = { ...ai, op: 'change' as const, diff: { rows: [], intent: [{ kind: 'del', text: 'Old words' }, { kind: 'add', text: 'New words' }] } as never };
    expect(card({ step: 'review', item: reworded })).toContain('words proposed by the AI');
    expect(card({ step: 'review', item: { ...reworded, personsWords: ['intent'] as Array<'title' | 'intent'> } })).not.toContain('words proposed by the AI');
    // A change or an extension keeps the title the person gave, also when the AI proposed the change.
    expect(row({ ...ai, op: 'change' })).toBe('Change the mandate for Sales Title: Quotes');
  });
  it('an area name is cleaned and cut before it stands in the headline', () => {
    const t = title({ ...item, profile: { ...SALES, name: `Sales\u202E\n${'x'.repeat(200)}` } });
    expect(t).toMatch(/^New mandate for Sales x+…?$/);
    expect(t.length).toBeLessThanOrEqual('New mandate for '.length + 40);
  });
  it('a mandate the AI gave no title: the name the gateway gave it is not called the AI\'s', () => {
    const html = card({ step: 'review', item: { ...item, proposalId: 'prop-12345678', title: 'Sales (proposed by AI)' } });
    expect(html).not.toContain('data-testid="approval-ai-text"');
    expect(html).toMatch(/data-testid="mandate-title-label">Title</);
  });

  it('the review shows what is signed: title, summary line, who prepared it, limits, scope, how long, approvers folded, the intent; the touch button pinned (A2)', () => {
    const html = card({ step: 'review', item });
    expect(html).toContain('data-testid="give-title"');
    expect(html).toContain('data-testid="mandate-summary"');
    expect(html).toContain('Prepared on Office Mac');
    expect(html).toContain('data-testid="mandate-limits"');
    expect(html).not.toContain('>profile<'); // the profile id is not a limit
    expect(html).toContain('data-testid="mandate-scope"');
    expect(html).toContain('€1,000'); // money the one way (the gateway's card reads the same)
    expect(html).toContain('14 days (until '); // the granted duration, with the date it gives
    expect(html).toContain(P.giveCheckCode); // the identity code folded (DEC-88)
    expect(html).toContain('Why: quotes wait two days.');
    expect(html).toMatch(/<footer class="av3-foot">[\s\S]*data-testid="btn-give"[\s\S]*<\/footer>/);
    expect(html).toContain(P.giveButton);
  });

  it('the end shown is the end that is signed, also for a give opened days after it was prepared', () => {
    const payload = { ...item.payload, issued_at: NOW - 5 * 86400, expires_at: NOW + 9 * 86400 } as unknown as MandatePayload;
    const of = (at: number) => /data-testid="mandate-valid">([^<]*)</.exec(renderToStaticMarkup(
      <GiveCard state={{ step: 'review', item: { ...item, payload } }} nowSeconds={at} onGive={noop} onLater={noop} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" />))![1];
    expect(of(NOW)).toBe(of(NOW - 5 * 86400));
    expect(of(NOW)).toMatch(/^14 days \(until /);
  });

  it('the commitment: a badge in the top line and a band right above the give button; Automatic in the amber', () => {
    const html = card({ step: 'review', item });
    expect(html).toContain('data-testid="mode-badge"');
    expect(html).toMatch(/data-testid="commitment-band"[\s\S]*Review Each Action[\s\S]*<footer class="av3-foot">/);
    const auto = card({ step: 'review', item: { ...item, payload: { ...item.payload, commitment_mode: 'automatic' } as MandatePayload } });
    expect(auto).toContain('mode-pill mode-automatic');
    expect(auto).toContain('mode-band mode-automatic');
  });

  it('Reject only for the AI\'s proposal, Request and History from what the computer sent, else the one approved line', () => {
    const rejectable = renderToStaticMarkup(<GiveCard state={{ step: 'review', item: { ...item, proposalId: 'prop-12345678' } }} nowSeconds={NOW} onGive={noop} onLater={noop} onReject={async () => ({})} onCancelTouch={noop} onCheckAgain={noop} onDone={noop} dismissLabel="Next" />);
    expect(rejectable).toContain('data-testid="btn-reject"');
    expect(card({ step: 'review', item })).not.toContain('data-testid="btn-reject"');
    expect(rejectable).toContain('Your computer did not send this. You can see it there.');
  });

  it('while the touch is asked: only the waiting line and Cancel, no give button (DEC-88)', () => {
    const html = card({ step: 'checking', item });
    expect(html).toContain('data-testid="touch-wait"');
    expect(html).toContain('data-testid="touch-cancel"');
    expect(html).not.toContain('data-testid="btn-give"');
  });

  it('a failed touch: the error with Try again and Cancel', () => {
    const html = card({ step: 'checking', item, error: 'Your touch did not work this time.' });
    expect(html).toContain('data-testid="touch-failed"');
    expect(html).toContain('data-testid="touch-retry"');
  });

  it('signing, then the gateway\'s own result: "Signed" and who received it (A5)', () => {
    expect(card({ step: 'sending', item })).toContain('data-testid="decision-working"');
    const html = card({ step: 'signed', item, receivedBy: 'Office Mac' });
    expect(html).toContain('data-testid="decision-stamp"');
    expect(html).toContain(P.giveSigned);
    expect(html).toContain(P.giveReceivedBy('Office Mac'));
    expect(html).not.toContain('data-testid="btn-give"');
  });

  it('not received: ONE state, problem first, "Check again" primary and Next (UI review, DEC-88)', () => {
    const html = card({ step: 'not_received', item, grant: {} as MandateGrant, checking: false, checkedOnce: false });
    expect(html).toContain('data-testid="decision-unknown"');
    expect(html).toContain(P.giveNotReceived('Office Mac'));
    expect(html).not.toContain('data-testid="decision-stamp"');
    expect(html).toMatch(/data-testid="result-check"[^>]*>Check again/);
    expect(html).toContain('data-testid="result-dismiss"');
  });
});

describe('ending a mandate on the phone', () => {
  const m: OwnMandate = { authorizationId: 'authz_x', mandateId: 'mandate-1', version: 1, title: 'Quotes', expiresAt: NOW + 86400, mode: 'review', fields: {}, givenOn: null, givenAt: null };

  it('the list offers End on each of the person\'s mandates (44 px)', () => {
    const html = renderToStaticMarkup(<OwnMandates items={[m]} onEnd={noop} />);
    expect(html).toContain('data-testid="btn-end"');
    expect(html).toContain('min-height:44px');
  });

  it('a row shows the mandate\'s own title (the gateway\'s), no "The mandate for" prefix, and the end as a local date and time (B2)', () => {
    const setup: OwnMandate = { ...m, title: 'Setup: calendar, records, email', expiresAt: NOW + 3600 };
    const html = renderToStaticMarkup(<OwnMandates items={[setup]} onEnd={noop} />);
    expect(html).toMatch(/data-testid="own-mandate-title"[^>]*>Setup: calendar, records, email</);
    expect(html).not.toContain('The mandate for');
    const until = new Date((NOW + 3600) * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    expect(html).toContain(P.mineActiveUntil(until));
    expect(html).not.toContain('today');
  });

  it('a mandate ended on another device is said under "Your mandates", not as a waiting item', () => {
    const html = renderToStaticMarkup(<OwnMandates items={[]} notes={[P.noticeEnded('Calendar', 'Office Mac')]} onEnd={noop} />);
    expect(html.indexOf(P.mineTitle)).toBeLessThan(html.indexOf(P.noticeEnded('Calendar', 'Office Mac')));
    expect(renderToStaticMarkup(<OwnMandates items={[]} onEnd={noop} />)).toBe('');
  });

  it('the end screen is the gateway\'s screen 4: warning, "Keep it" above the button that names what ends; no touch (B2)', () => {
    const html = renderToStaticMarkup(<EndScreen state={{ step: 'confirm', item: m }} onEnd={noop} onKeep={noop} onDone={noop} />);
    expect(html).toContain('data-testid="end-warning"');
    expect(html.indexOf('data-testid="end-keep"')).toBeLessThan(html.indexOf('data-testid="end-confirm"'));
    expect(html).toContain('Quotes');
  });

  it('done: said, with the way back', () => {
    const html = renderToStaticMarkup(<EndScreen state={{ step: 'done', item: m }} onEnd={noop} onKeep={noop} onDone={noop} />);
    expect(html).toContain('data-testid="end-done"');
  });
});
