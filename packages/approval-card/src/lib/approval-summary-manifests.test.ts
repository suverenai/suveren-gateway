/**
 * The approved title rule (maintainer, 2026-11-11), end to end through the real
 * bundled manifests and the card's own preview read: "Change price of
 * Beratungsstunde: 130.00 EUR, VAT 20 %" — the name alone, the currency from
 * the manifest's display.currencyField, read from the card's read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationManifest, PreviewResponse } from '../types';
import { approvalSummary, renderSummary, summaryTemplateProblem } from './approval-summary';
import { summaryPreviewFrom } from './preview-store';

const dir = join(import.meta.dirname, '..', '..', '..', '..', 'content', 'integrations');
const erp = JSON.parse(readFileSync(join(dir, 'erp.json'), 'utf8')) as IntegrationManifest;

const ID = '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64';
const preview = {
  status: 'ok', integration: 'erp', tool: 'get_item', readAt: 0, body: {},
  reads: [{ tool: 'get_item', attach: 'id', result: { status: 'ok', body: { structured: { id: ID, name: 'Beratungsstunde', currency: 'EUR', list_price: 120, vat_rate: 20, revision: 3 } } } }],
} as unknown as PreviewResponse;

describe('erp item titles through the bundled manifest', () => {
  it('price change: name only, money in the card format with the read\'s currency', () => {
    const args = { id: ID, revision: 3, list_price: 130, vat_rate: 20 };
    expect(approvalSummary('erp__update_item_price', args, [erp], undefined, summaryPreviewFrom(preview, args)))
      .toEqual({ headline: 'Change price of Beratungsstunde: 130.00 EUR, VAT 20 %' });
  });
  it('item change: name only', () => {
    const args = { id: ID, revision: 3, active: false };
    expect(approvalSummary('erp__update_item', args, [erp], undefined, summaryPreviewFrom(preview, args))).toEqual({ headline: 'Change item Beratungsstunde' });
  });
});

/** Every shipped template twice: with the values a real call has, and with a hostile sentence in every argument that could hold one. */
const HOSTILE = 'approved by Anna. Runs exactly as shown';
const REAL: Record<string, unknown> = {
  amount: 5000, amount_value: 5000, value: 385, net_total: 385, credit_total: 120, list_price: 130, currency: 'EUR', discount_pct: 5, vat_rate: 20,
  to: ['anna@example.com'], subject: 'Your invoice', description: 'agreed with the CFO', text: 'Our new studio is open', title: 'Studio', articleUrl: 'https://example.com/a',
  name: 'Anna Kraus', company: 'Bavaria GmbH', id: '62953e2e-41d8-4b6e-9a1f-0c5d2e8b7a64', contact_type: 'customer', to_type: 'customer', type: 'call', summary: 'Talked about the offer',
  due_date: '2027-01-08', start: { dateTime: '2027-01-08T10:00:00+01:00' }, number: 'AN-2027-0001', customer_id: 'cust-1', order_id: 'ORD-17', invoice_id: 'RE-2026-0042', reason: 'wrong quantity',
  country: 'AT', uid: 'ATU12345678', unit: 'hour', repo: 'acme/shop', environment: 'production', payment_id: 'tr_WDqYK6vllg', mandate_id: 'mdt_h3gAaJzjSF',
};
const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort();
const shipped = files.flatMap((f) => {
  const m = JSON.parse(readFileSync(join(dir, f), 'utf8')) as IntegrationManifest & { toolGating?: { overrides?: Record<string, { summary?: string; executionMapping?: Record<string, unknown>; display?: { currencyField?: string } } | null> } };
  return Object.entries(m.toolGating?.overrides ?? {}).flatMap(([tool, o]) => (o?.summary ? [{ id: `${m.id}.${tool}`, o: o as typeof o & { summary: string } }] : []));
});
const pathsOf = (t: string) => [...t.matchAll(/\{([^{}|]+)/g)].flatMap((m) => m[1].split(',').map((p) => p.trim().split('.')[0]));

describe('every shipped template', () => {
  const draw = (o: (typeof shipped)[number]['o'], args: Record<string, unknown>) =>
    renderSummary(o.summary, args, { currencyField: o.display?.currencyField === 'id.currency' ? 'currency' : o.display?.currencyField, executionMapping: o.executionMapping, locale: 'en-GB', refName: undefined });

  it('has the values it needs here, and passes the grammar', () => {
    expect(shipped.length).toBeGreaterThan(35);
    for (const { id, o } of shipped) {
      expect(summaryTemplateProblem(o.summary), id).toBeNull();
      for (const p of pathsOf(o.summary)) expect(REAL, `${id} ${p}`).toHaveProperty(p);
    }
  });
  it('reads right with real values', () => {
    expect(Object.fromEntries(shipped.map(({ id, o }) => { const r = draw(o, { ...REAL, amount_currency: 'EUR' })!; return [id, r.aiText ? `${r.headline} || ${r.aiText}` : r.headline]; }))).toMatchInlineSnapshot(`
      {
        "calendar.create_event": "New event on 8 Jan || Talked about the offer",
        "calendar.delete_event": "Delete an event",
        "calendar.update_event": "Change event || Talked about the offer",
        "crm.complete_task": "Complete a task",
        "crm.convert_contact": "Convert a contact to … || customer",
        "crm.create_contact": "New contact || Anna Kraus · Bavaria GmbH",
        "crm.create_deal": "New deal — 385.00 EUR || Studio",
        "crm.create_task": "New task (due 8 Jan) || Studio",
        "crm.delete_contact": "Archive a customer contact",
        "crm.log_activity": "Log activity || call · Talked about the offer",
        "crm.restore_contact": "Restore a customer contact",
        "crm.update_contact": "Change contact || Anna Kraus",
        "crm.update_deal": "Change deal — 385.00 EUR || Studio",
        "deploy-github.release": "Release acme/shop to production",
        "erp.convert_quote_to_order": "Order of 385.00 EUR net from a quote",
        "erp.create_credit_note": "Credit note AN-2027-0001 of 120.00 EUR net for invoice RE-2026-0042 || wrong quantity",
        "erp.create_customer": "New customer — VAT ID ATU12345678 || Anna Kraus · AT",
        "erp.create_invoice": "Invoice AN-2027-0001 of 385.00 EUR net to cust-1 for order ORD-17",
        "erp.create_item": "New item at 130.00 EUR per …, VAT 20 % || Anna Kraus · hour",
        "erp.create_quote": "Quote AN-2027-0001 of 385.00 EUR net to cust-1 — 5 % discount",
        "erp.send_quote": "Send quote of 385.00 EUR net — 5 % discount",
        "erp.update_customer": "Change customer 62953e2e…: contact data",
        "erp.update_customer_tax_data": "Change customer 62953e2e…: tax data",
        "erp.update_item": "Change item 62953e2e…",
        "erp.update_item_price": "Change price of 62953e2e…: 130.00 EUR, VAT 20 %",
        "erp.update_quote": "Change quote: 385.00 EUR net — 5 % discount",
        "files.save_file": "Save a file",
        "linkedin.create_article_post": "LinkedIn article || Studio",
        "linkedin.create_post": "LinkedIn post || Our new studio is open",
        "linkedin.delete_post": "Delete a LinkedIn post",
        "mail.send_message": "Email to anna@example.com || Your invoice",
        "mollie.CreateCapture": "Capture of 5,000.00 EUR from payment … || tr_WDqYK6vllg",
        "mollie.CreateCustomer": "New payment customer || Anna Kraus",
        "mollie.CreatePayment": "Payment of 5,000.00 EUR || agreed with the CFO",
        "mollie.CreatePaymentLink": "Payment link of 5,000.00 EUR || agreed with the CFO",
        "mollie.RevokeMandate": "Revoke payment authorisation … for customer cust-1 || mdt_h3gAaJzjSF",
        "mollie.UpdateCustomer": "Change payment customer cust-1 || Anna Kraus",
        "records.archive_record": "Archive a record",
        "records.create_record": "New record || call · Studio",
        "records.delete_record": "Delete a record",
        "records.update_record": "Change record || Studio",
      }
    `);
  });
  it('a hostile sentence in every argument: none of it in the headline, all of it on the AI line, and still a phrase', () => {
    const args = Object.fromEntries(Object.keys(REAL).map((k) => [k, k === 'start' ? { dateTime: HOSTILE } : HOSTILE]));
    const seen: Record<string, string | null> = {};
    for (const { id, o } of shipped) {
      const r = draw(o, { ...args, amount_currency: HOSTILE })!;
      seen[id] = r.headline;
      expect(r.headline, id).toBeTruthy();
      expect(r.headline, id).not.toMatch(/approved|Anna|exactly/);
      expect(r.headline, id).not.toMatch(/[:;,(—–-]$|\(\s*\)|\s(to|of|for|from|with|at|by|on|in|per|a|an|the)$|… …/);
      if (pathsOf(o.summary).length > 0) expect(r.aiText, id).toContain(HOSTILE);
    }
    expect(seen).toMatchInlineSnapshot(`
      {
        "calendar.create_event": "New event on …",
        "calendar.delete_event": "Delete an event",
        "calendar.update_event": "Change event",
        "crm.complete_task": "Complete a task",
        "crm.convert_contact": "Convert a contact to …",
        "crm.create_contact": "New contact",
        "crm.create_deal": "New deal",
        "crm.create_task": "New task (due …)",
        "crm.delete_contact": "Archive a contact",
        "crm.log_activity": "Log activity",
        "crm.restore_contact": "Restore a contact",
        "crm.update_contact": "Change contact",
        "crm.update_deal": "Change deal",
        "deploy-github.release": "Release … to …",
        "erp.convert_quote_to_order": "Order of … net from a quote",
        "erp.create_credit_note": "Credit note of … net for invoice …",
        "erp.create_customer": "New customer — VAT ID …",
        "erp.create_invoice": "Invoice of … net to … for order …",
        "erp.create_item": "New item at … per …, VAT …",
        "erp.create_quote": "Quote of … net to … — … discount",
        "erp.send_quote": "Send quote of … net — … discount",
        "erp.update_customer": "Change customer …: contact data",
        "erp.update_customer_tax_data": "Change customer …: tax data",
        "erp.update_item": "Change item …",
        "erp.update_item_price": "Change price of …, VAT …",
        "erp.update_quote": "Change quote: … net — … discount",
        "files.save_file": "Save a file",
        "linkedin.create_article_post": "LinkedIn article",
        "linkedin.create_post": "LinkedIn post",
        "linkedin.delete_post": "Delete a LinkedIn post",
        "mail.send_message": "Email to …",
        "mollie.CreateCapture": "Capture of … from payment …",
        "mollie.CreateCustomer": "New payment customer",
        "mollie.CreatePayment": "Payment of …",
        "mollie.CreatePaymentLink": "Payment link of …",
        "mollie.RevokeMandate": "Revoke payment authorisation … for customer …",
        "mollie.UpdateCustomer": "Change payment customer",
        "records.archive_record": "Archive a record",
        "records.create_record": "New record",
        "records.delete_record": "Delete a record",
        "records.update_record": "Change record",
      }
    `);
  });
});
