/**
 * The approval card's and the ticket's summary rows for an argument that is
 * not a plain string or number — an invoice's `service_period` (one record)
 * and `lines` (a list of records). They were shown as "—" although the value
 * is there and sealed (maintainer, 2026-10-18, ticket of TEST-2026-0002).
 */
import { describe, it, expect } from 'vitest';
import { buildCreationView } from './preview-render';

const ARGS = {
  customer_id: 'test-maria',
  number: 'TEST-2026-0002',
  document_date: '2026-10-18',
  service_period: { from: '2026-10-18', to: '2026-10-18' },
  lines: [{ description: 'Testleistung', qty: 1, unit_price: 1, vat_rate: 20 }],
  net_total: 1,
  currency: 'EUR',
  tags: ['a', 'b'],
};

describe('buildCreationView — nested argument values', () => {
  const view = buildCreationView(ARGS, [], { labels: { service_period: 'Service period' } } as never);
  const row = (key: string) => view.rows.find((r) => r.key === key)!;

  it('one record → one compact line, labelled by its keys', () => {
    const r = row('service_period');
    expect(r.kind).toBe('scalar');
    expect(r.kind === 'scalar' && r.value).toBe('From: 2026-10-18 · To: 2026-10-18');
  });

  it('a list of records → a table with one row per record', () => {
    const r = row('lines');
    expect(r.kind).toBe('table');
    if (r.kind !== 'table') return;
    expect(r.table.columns.map((c) => c.key)).toEqual(['description', 'qty', 'unit_price', 'vat_rate']);
    expect(r.table.rows[0].cells.map((c) => c.value)).toEqual(['Testleistung', '1', '1', '20']);
  });

  it('a list of plain values → comma-joined', () => {
    const r = row('tags');
    expect(r.kind === 'scalar' && r.value).toBe('a, b');
  });

  it('plain values are unchanged', () => {
    const r = row('number');
    expect(r.kind === 'scalar' && r.value).toBe('TEST-2026-0002');
  });
});

describe('nestedValueView — the ticket\'s "What was sent" uses the same rule', () => {
  it('sealed attachment fingerprints → a table, not JSON', async () => {
    const { nestedValueView } = await import('./preview-render');
    const v = nestedValueView([{ filename: 'TEST-2026-0002.pdf', sha256: '0202ae29' }]);
    expect(v && 'table' in v && v.table.columns.map((c) => c.label)).toEqual(['Filename', 'Sha256']);
  });
  it('plain values → null (shown as themselves)', async () => {
    const { nestedValueView } = await import('./preview-render');
    expect(nestedValueView('x')).toBeNull();
    expect(nestedValueView(['a', 'b'])).toBeNull();
  });
});

describe('lists inside a record (load_simulation package — Rehearsal 2026-10-19)', () => {
  it('a list of records inside a record is written out in full, never a count or "—" (security plan A8)', async () => {
    const { nestedValueView } = await import('./preview-render');
    const v = nestedValueView({ name: 'Muster', cases: [{ id: 'c1' }, { id: 'c2' }], customers: [{ id: 'x' }], tags: ['a', 'b'], empty: [] });
    expect(v && 'text' in v && v.text).toBe('Name: Muster · Cases: [Id: c1] [Id: c2] · Customers: [Id: x] · Tags: a, b · Empty: —');
  });
});

describe('nested values that will run are shown whole (security plan A8)', () => {
  it('a deep list inside a record keeps every value', async () => {
    const { nestedValueView, compactValue } = await import('./preview-render');
    const v = nestedValueView({ to: 'a@x.example', rules: [{ when: 'late', do: ['notify', 'refund'], limit: { max: 5, ccy: 'EUR' } }] });
    const text = v && 'text' in v ? v.text : '';
    for (const part of ['late', 'notify', 'refund', '5', 'EUR']) expect(text).toContain(part);
    expect(text).not.toMatch(/entr(y|ies)|—/);
    expect(compactValue([{ a: 1 }, { a: 2 }])).toBe('[A: 1] [A: 2]');
  });
  it('a table cell holding a list shows the list, not a dash', async () => {
    const { nestedValueView } = await import('./preview-render');
    const v = nestedValueView([{ name: 'x', parts: [{ sku: 'p1', qty: 2 }, { sku: 'p2', qty: 3 }] }]);
    const cells = v && 'table' in v ? v.table.rows[0].cells.map((c) => c.value) : [];
    expect(cells).toEqual(['x', '[Sku: p1 · Qty: 2] [Sku: p2 · Qty: 3]']);
  });
});

describe('a table of the call\'s own values (Rehearsal A3, 2026-10-19)', () => {
  it('is sealed (not "from the system") and formats money as the manifest declares', async () => {
    const { buildCreationView } = await import('./preview-render');
    const view = buildCreationView(
      { lines: [{ description: 'Keilriemen', qty: 10, unit_price: 38.5 }], currency: 'EUR' },
      [],
      { money: ['lines[].unit_price'], currencyField: 'currency' } as never,
    );
    const row = view.rows.find((r) => r.key === 'lines')!;
    if (row.kind !== 'table') throw new Error('expected a table');
    expect(row.table.rows[0].cells.every((c) => c.sealed)).toBe(true);
    expect(row.table.rows[0].cells[2].value).toBe('38.50 EUR');
    expect(row.table.rows[0].cells[1].value).toBe('10'); // not money-hinted
  });
});
