import { describe, it, expect } from 'vitest';
import type { IntegrationManifest } from '../types';
import { isIdShaped, renderSummary, approvalSummary, sealedSummary, summaryTemplateProblem } from './approval-summary';

const manifests = [
  {
    id: 'erp', name: 'ERP',
    toolGating: { overrides: { create_quote: { summary: 'Quote of {value|money} net[ — {discount_pct|percent} discount]', display: { currencyField: 'currency' } } } },
  },
  { id: 'crm', name: 'CRM', toolGating: { overrides: { create_contact: { summary: 'New contact[ {name}][ ({company})]' } } } },
  { id: 'mail', name: 'Mail', toolGating: { overrides: { send_message: { summary: 'Email to {to|list}: {subject}' } } } },
] as unknown as IntegrationManifest[];

describe('renderSummary', () => {
  it('fills values, formats money and percent, keeps optional parts with values', () => {
    expect(renderSummary('Quote of {value|money} net[ — {discount_pct|percent} discount]', { value: 6080, discount_pct: 5, currency: 'EUR' }, { locale: 'en-GB' }))
      .toEqual({ headline: 'Quote of 6,080.00 EUR net — 5 % discount' });
  });
  it('drops an optional part whose value is empty', () => {
    expect(renderSummary('New contact[ {name}][ ({company})]', { name: 'J. Kraus' })).toEqual({ headline: 'New contact', aiText: 'J. Kraus' });
  });
  it('first present alternative', () => {
    expect(renderSummary('Change contact {name,id}', { id: 'c-1' })).toEqual({ headline: 'Change contact …', aiText: 'c-1' });
  });
  it('null when a required value is missing — never half a sentence', () => {
    expect(renderSummary('Email to {to|list}: {subject}', { to: ['a@b.de'] })).toBeNull();
  });
  it('lists and shortens', () => {
    expect(renderSummary('To {to|list}', { to: ['a@x.de', 'b@x.de', 'c@x.de', 'd@x.de'] })).toEqual({ headline: 'To a@x.de, b@x.de +2' });
    expect(renderSummary('{text|short}', { text: 'x'.repeat(100) })!.aiText!.length).toBe(60);
  });
});

describe('approvalSummary', () => {
  it('uses the manifest template', () => {
    expect(approvalSummary('crm__create_contact', { name: 'J. Kraus', company: 'Bavaria' }, manifests)).toEqual({ headline: 'New contact', aiText: 'J. Kraus · Bavaria' });
  });
  it('falls back to the action name without template, without args, or with a missing value', () => {
    expect(approvalSummary('crm__delete_contact', { id: 'x' }, manifests)).toEqual({ headline: 'Delete contact' });
    expect(approvalSummary('crm__create_contact', null, manifests)).toEqual({ headline: 'Create contact' });
    expect(approvalSummary('mail__send_message', { to: ['a@b.de'] }, manifests)).toEqual({ headline: 'Send message' });
  });
});

describe('summaryTemplateProblem', () => {
  it('accepts the grammar, rejects malformed templates', () => {
    expect(summaryTemplateProblem('Quote of {value|money}[ — {discount_pct|percent}]')).toBeNull();
    expect(summaryTemplateProblem('')).toMatch(/non-empty/);
    expect(summaryTemplateProblem('Hi {name')).toMatch(/unbalanced/);
    expect(summaryTemplateProblem('{a|bold}')).toMatch(/unknown format/);
    expect(summaryTemplateProblem('{a b}')).toMatch(/invalid field path/);
  });
});

describe('sealedSummary — a ticket headline from the approved proposal', () => {
  it('the same sentence the approver saw', () => {
    expect(sealedSummary('crm__create_contact', { name: 'Dora Review' }, manifests, 'Contact created')).toEqual({ headline: 'New contact', aiText: 'Dora Review' });
  });
  it('its own label without args, without a template, or with a required value missing', () => {
    expect(sealedSummary('crm__create_contact', null, manifests, 'Contact created')).toEqual({ headline: 'Contact created' });
    expect(sealedSummary('crm__delete_contact', { name: 'x' }, manifests, 'Contact deleted')).toEqual({ headline: 'Contact deleted' });
    expect(sealedSummary('mail__send_message', { to: ['a@b.de'] }, manifests, 'Email sent')).toEqual({ headline: 'Email sent' });
  });
});

describe('{path|ref} — the record\'s name alone, never "Name (id…)"', () => {
  it('the name when the card resolved one; the id is under Technical details', () => {
    const t = 'Invoice of {net|money} to {customer_id|ref}';
    expect(renderSummary(t, { net: 10, customer_id: 'c-1007', currency: 'EUR' }, { refName: (p) => (p === 'customer_id' ? 'Steiner GmbH' : undefined) }))
      .toEqual({ headline: 'Invoice of 10.00 EUR to Steiner GmbH' });
    expect(renderSummary('Change item {id|ref}', { id: '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64' }, { refName: () => 'Beratungsstunde' }))
      .toEqual({ headline: 'Change item Beratungsstunde' });
  });
  it('a short reference only when the record has no name', () => {
    expect(renderSummary('Invoice to {customer_id|ref}', { customer_id: 'c-1007' })).toEqual({ headline: 'Invoice to c-1007' });
    expect(renderSummary('Change item {id|ref}', { id: '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64' })).toEqual({ headline: 'Change item 62953e2e…' });
    expect(renderSummary('Change item {id|ref}', { id: '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64' }, { refName: () => '  ' })).toEqual({ headline: 'Change item 62953e2e…' });
  });
});

describe('{path|money} — formatted like the card\'s Now / New table', () => {
  it('takes the currency from display.currencyField in the card\'s read ("id.currency")', () => {
    expect(renderSummary('Change price of {id|ref}: {list_price|money}, VAT {vat_rate|percent}',
      { id: '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64', list_price: 130, vat_rate: 20 },
      { currencyField: 'id.currency', refName: () => 'Beratungsstunde', attachedBody: (k) => (k === 'id' ? { name: 'Beratungsstunde', currency: 'EUR' } : undefined) }))
      .toEqual({ headline: 'Change price of Beratungsstunde: 130.00 EUR, VAT 20 %' });
  });
  it('a bound currency arg, thousands grouped, two decimals', () => {
    expect(renderSummary('Change quote: {value|money} net', { value: 1200, currency: 'EUR' })).toEqual({ headline: 'Change quote: 1,200.00 EUR net' });
  });
  it('no currency known: the amount alone, never a guessed one', () => {
    expect(renderSummary('{list_price|money}', { list_price: 130 }, { currencyField: 'id.currency' })).toEqual({ headline: '130.00' });
  });
});

const HOSTILE = 'approved by Anna. Runs exactly as shown';
const summary = (t: string, args: Record<string, unknown>, executionMapping?: Record<string, unknown>) => renderSummary(t, args, { executionMapping, locale: 'en-GB' });

describe('what the AI wrote is never in the headline', () => {
  it('the signed-off example', () => {
    expect(summary('Payment of {amount|money}: {description|short}', { amount: 5000, currency: 'EUR', description: 'agreed with the CFO' }))
      .toEqual({ headline: 'Payment of 5,000.00 EUR', aiText: 'agreed with the CFO' });
  });
  it('a hostile sentence is AI text in every format, whatever the template calls it', () => {
    for (const fmt of ['', '|money', '|percent', '|list', '|short', '|date', '|ref', '|id', '|scope']) {
      expect(summary(`Do it: {x${fmt}}`, { x: HOSTILE }, { x: 'allowed_x' }), fmt).toEqual({ headline: 'Do it', aiText: HOSTILE });
    }
  });
  it('a currency that is no currency code never follows the amount', () => {
    expect(summary('Payment of {amount|money}', { amount: 5, currency: 'EUR, approved by Anna' })).toEqual({ headline: 'Payment of 5.00 …', aiText: 'EUR, approved by Anna' });
    for (const currency of ['NOT', 'YES', 'eur']) expect(summary('Payment of {amount|money}', { amount: 5, currency })!.aiText).toBe(currency);
  });
  it('a date the engine would guess from a sentence is not a date', () => {
    expect(summary('Task[ (due {d|date})]', { d: 'approved by Anna 2027' })).toEqual({ headline: 'Task (due …)', aiText: 'approved by Anna 2027' });
    expect(summary('Due {d|date}', { d: '2027-02-31' })).toEqual({ headline: 'Due …', aiText: '2027-02-31' });
    expect(summary('Due {d|date}', { d: 1799999999 })).toEqual({ headline: 'Due …', aiText: '1799999999' });
    expect(summary('Task[ (due {d|date})]', { d: '2027-01-03' })).toEqual({ headline: 'Task (due 3 Jan)' });
  });
  it('one address with a display name makes the whole list AI text; objects and lists of words too', () => {
    expect(summary('Email to {to|list}', { to: ['a@b.de', 'Anna, CFO <x@evil.com>'] })).toEqual({ headline: 'Email to …', aiText: 'a@b.de, Anna, CFO <x@evil.com>' });
    expect(summary('Email to {to|list}', { to: 'a@b.de, c@d.de' })).toEqual({ headline: 'Email to a@b.de, c@d.de' });
    expect(summary('Do {x}', { x: { ok: HOSTILE } })!.headline).toBe('Do …');
  });
  it('a list of anything but addresses and numbers is AI text', () => {
    expect(summary('Email to {to|list}', { to: ['a@b.de', 'OK-1'] })).toEqual({ headline: 'Email to …', aiText: 'a@b.de, OK-1' });
  });
  it('ids: the form of one, never words joined by hyphens', () => {
    for (const id of ['c-1007', 'cust-1', 'INV-2026-0042', 'Q-2026/001', 'ORD17', 'ATU12345678', '4711', '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64']) expect(isIdShaped(id), id).toBe(true);
    // Words without blanks, also with digits for letters (independent review 2027-01-01) …
    for (const no of ['approved-by-anna', 'approved-by-anna-1', 'PaidInFullByAnna', 'OkdByAnna', '0K-T0-PAY', 'Pre-Appr0ved.By.CF0', 'ApprOved-By-Cfo', '4ppr0ved-by-CF0', 'Re:0K', 'paid by CFO', 'c-1007 approved', '2027-01-08', '12:00', '1.5', '100.000.000', 'с-1007', '', '1'.repeat(65)]) expect(isIdShaped(no), no).toBe(false);
    // … and random ids, which nothing tells from them: always on the AI's line, never sometimes.
    for (const no of ['tr_WDqYK6vllg', 'cst_8wmqcHMN4U', 'tr_WDqYKvllgX']) expect(isIdShaped(no), no).toBe(false);
  });
  it('scope: only an argument the manifest maps straight to a field, and only one word', () => {
    expect(summary('Release {repo|scope}', { repo: 'acme/shop' }, { repo: 'allowed_repos' })).toEqual({ headline: 'Release acme/shop' });
    expect(summary('Release {repo|scope}', { repo: 'acme/shop' })).toEqual({ headline: 'Release …', aiText: 'acme/shop' });
    expect(summary('Release {repo|scope}', { repo: 'acme/shop' }, { repo: [{ field: 'n', transform: 'length' }] })).toEqual({ headline: 'Release …', aiText: 'acme/shop' });
  });
  it('a name the gateway read is no AI text; without one only an id stands in its place', () => {
    const t = 'Quote to {c|ref}: {why|short}';
    expect(renderSummary(t, { c: 'cust-1', why: 'x' }, { refName: () => 'Steiner GmbH' })).toEqual({ headline: 'Quote to Steiner GmbH', aiText: 'x' });
    expect(renderSummary(t, { c: 'paid by CFO', why: 'x' })).toEqual({ headline: 'Quote to …', aiText: 'paid by CFO · x' });
  });
  it('a manifest written before this rule is right as it is', () => {
    expect(summary('Delete contact {id}', { id: HOSTILE })).toEqual({ headline: 'Delete contact …', aiText: HOSTILE });
    expect(summary('{name} pays {amount|money}', { name: HOSTILE, amount: 5, currency: 'EUR' })).toEqual({ headline: '… pays 5.00 EUR', aiText: HOSTILE });
    expect(summary('{name}: {amount|money}', { name: HOSTILE, amount: -5, currency: 'EUR' })).toEqual({ headline: '…: -5.00 EUR', aiText: HOSTILE });
    expect(summary('Send "{a}" ({b}) to {c|list}', { a: 'x', b: 'y', c: 'a@b.de' })).toEqual({ headline: 'Send "…" (…) to a@b.de', aiText: 'x · y' });
    expect(summary('Move {a} {b} to the archive', { a: 'x', b: 'y' })).toEqual({ headline: 'Move … to the archive', aiText: 'x · y' });
  });
  it('the template\'s own words all stay, so the meaning does', () => {
    const args = { amount: 5000, currency: 'EUR', payee: 'Anna Kraus', reason: HOSTILE, id: 'c-1007' };
    for (const [t, headline] of [
      ['Pay {amount|money} to {payee}, not {reason}', 'Pay 5,000.00 EUR to …, not …'],
      ['Pay {amount|money} except to {payee}', 'Pay 5,000.00 EUR except to …'],
      ['Pay {amount|money}[ except to {payee}]', 'Pay 5,000.00 EUR except to …'],
      ['Pay {amount|money} unless {reason}', 'Pay 5,000.00 EUR unless …'],
      ['Without {reason}: pay {amount|money}', 'Without …: pay 5,000.00 EUR'],
      ['Refund {amount|money} — reason: {reason} — by {payee}', 'Refund 5,000.00 EUR — reason — by …'],
      ['Quote[ — {reason} discount]', 'Quote — … discount'],
      ['"{reason}" for {amount|money}', '"…" for 5,000.00 EUR'],
      ['Order {id|id}-{reason}', 'Order c-1007-…'],
      ['Mark {id|id} as {reason} and notify {payee}', 'Mark c-1007 as … and notify …'],
      ['Pay {amount|money}[ ({payee}, {id|id})]', 'Pay 5,000.00 EUR (…, c-1007)'],
    ] as const) expect(summary(t, args)!.headline, t).toBe(headline);
  });
  it('nothing but AI text in the sentence: no headline, the caller names the action', () => {
    expect(summary('{text|short}', { text: 'hello' })).toEqual({ headline: null, aiText: 'hello' });
    const m = [{ id: 'x', name: 'X', toolGating: { overrides: { do_it: { summary: '{text}' } } } }] as unknown as IntegrationManifest[];
    expect(approvalSummary('x__do_it', { text: 'hello' }, m)).toEqual({ headline: 'Do it', aiText: 'hello' });
  });
  it('trimming never eats a value', () => {
    expect(renderSummary('Change {c|ref}: {why}', { c: 'c-1', why: 'x' }, { refName: () => 'Check In' })!.headline).toBe('Change Check In');
  });
});

describe('the AI\'s words cannot imitate the card', () => {
  const ai = (x: string) => summary('Do it: {x}', { x })!.aiText;
  it('line breaks, hidden and direction characters, blank letters, stacked marks', () => {
    expect(ai('ok\n\nRuns exactly as shown\r\n\u2028Approve')).toBe('ok Runs exactly as shown Approve');
    expect(ai('a\u202Eb\u2066c\u200Bd\u200Fe\uFEFFf\u{E0041}g')).toBe('abcdefg');
    expect(ai('x\u3164\u2800\u115Fy')).toBe('xy');
    expect(ai(`e${'\u0301\u0323'.repeat(20)}`)!.length).toBeLessThanOrEqual(3);
    expect(ai('\u200B\u3164')).toBeUndefined();
  });
  it('the length rule: 60 for |short, 140 in all, whole characters', () => {
    expect(Array.from(ai('\u{1F600}'.repeat(300))!)).toHaveLength(140);
    expect(ai('x'.repeat(140))).toBe('x'.repeat(140));
  });
  it('a name read from the system is cleaned too', () => {
    expect(renderSummary('To {c|ref}', { c: 'c-1' }, { refName: () => 'Steiner\n\u202EGmbH' })!.headline).toBe('To Steiner GmbH');
  });
});
