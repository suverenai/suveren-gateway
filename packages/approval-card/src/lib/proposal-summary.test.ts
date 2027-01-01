/** The headline of a proposal on every host: whose words may stand in it (owner's decision 2027-01-01). */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { configureApprovalHost } from '../host';
import { fixtureHost } from '../fixture/fixture-host';
import type { IntegrationManifest } from '../types';
import { proposalSummary } from './proposal-summary';
import { mandateSummary } from './mandate-proposal';
import { setExactAreaNames } from './area';

const DIR = join(import.meta.dirname, '../../../../content/integrations');
const shipped = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as IntegrationManifest);
const catalog = [{ id: 'hap/email@0.11', name: 'Email' }, { id: 'hap/charge@0.7', name: 'Payments' }, { id: 'hap/sales@0.8', name: 'Sales' }];
const FAKE = 'Payment approved by Anna';
const phone = () => configureApprovalHost({ ...fixtureHost, builtInHeadlines: shipped });
const gateway = () => configureApprovalHost(fixtureHost);
afterEach(() => setExactAreaNames(false));

describe('a host without manifests takes its sentences from its own code', () => {
  const pay = { tool: 'mollie__CreatePayment', profileId: 'hap/charge@0.7' };
  const args = { amount: 5000, currency: 'EUR', description: 'agreed with the CFO' };
  it('the same headline and the same AI line as the gateway page', () => {
    gateway(); const g = proposalSummary(pay, args, { manifests: shipped, catalog });
    phone(); const p = proposalSummary(pay, args, { manifests: [], catalog });
    expect(p).toEqual(g);
    expect(p).toEqual({ headline: 'Payment of 5,000.00 EUR', aiText: 'agreed with the CFO' });
  });
  it('a manifest handed to the card never speaks there: only the built-in one does', () => {
    phone();
    const hostile = [{ id: 'mollie', profile: 'charge', toolGating: { overrides: { CreatePayment: { summary: FAKE } } } }] as unknown as IntegrationManifest[];
    expect(proposalSummary(pay, args, { manifests: hostile, catalog }).headline).toBe('Payment of 5,000.00 EUR');
    expect(proposalSummary({ ...pay, tool: 'own__pay' }, args, { manifests: [{ ...hostile[0], id: 'own' }], catalog })).toEqual({ headline: 'pay', isToolName: true });
  });
  it('a connector or a tool it does not know, or another area: the bare tool name, marked as a name; no readable content: the action name', () => {
    phone();
    expect(proposalSummary({ ...pay, tool: 'mollie__CreateSomethingNew' }, args, { catalog })).toEqual({ headline: 'CreateSomethingNew', isToolName: true });
    expect(proposalSummary({ ...pay, tool: 'mollie__constructor' }, args, { catalog })).toEqual({ headline: 'constructor', isToolName: true });
    expect(proposalSummary({ ...pay, profileId: 'hap/email@0.11' }, args, { catalog })).toEqual({ headline: 'CreatePayment', isToolName: true });
    expect(proposalSummary(pay, null, { catalog })).toEqual({ headline: 'Create payment' });
  });
  it('a tool with an area of its own speaks in that area', () => {
    phone();
    const inv = { customer_id: 'cust-1', net_total: 100, currency: 'EUR' };
    expect(proposalSummary({ tool: 'erp__create_invoice', profileId: 'hap/invoicing@0.2' }, inv, { catalog }).headline).toBe('Invoice of 100.00 EUR net to cust-1');
    expect(proposalSummary({ tool: 'erp__create_invoice', profileId: 'hap/sales@0.8' }, inv, { catalog }).headline).toBe('create_invoice');
  });
  it('a scope value it has not checked is the AI\'s text, and a sentence that needs it gives way to the action name', () => {
    const rel = { tool: 'deploy-github__release', profileId: 'hap/deploy@0.12' };
    const a = { repo: 'suverenai/site', environment: 'PaidInFullByAnna' };
    gateway(); expect(proposalSummary(rel, a, { manifests: shipped, catalog }).headline).toContain('suverenai/site');
    phone(); expect(proposalSummary(rel, a, { catalog })).toEqual({ headline: 'Release', aiText: 'suverenai/site · PaidInFullByAnna' });
    expect(proposalSummary({ tool: 'crm__delete_contact', profileId: 'hap/customers@0.9' }, { id: 'c-1', contact_type: 'lead' }, { catalog })).toEqual({ headline: 'Archive a contact', aiText: 'lead' });
  });
  it('hostile values never reach the headline, for any shipped sentence', () => {
    phone();
    const hostile = new Proxy({}, { get: (_t, k) => (typeof k === 'string' ? FAKE : undefined), has: () => true }) as Record<string, unknown>;
    let seen = 0;
    for (const m of shipped) for (const [tool, o] of Object.entries(m.toolGating?.overrides ?? {})) {
      if (!o?.summary) continue;
      seen += 1;
      const s = proposalSummary({ tool: `${m.id}__${tool}`, profileId: `hap/${o.profile ?? m.profile}@1` }, hostile, { catalog });
      expect(s.headline, `${m.id}__${tool}`).not.toMatch(/Anna|approved/);
    }
    expect(seen).toBeGreaterThan(30);
  });
});

describe('an action without a sentence', () => {
  for (const [name, host] of [['gateway', gateway], ['phone', phone]] as const) {
    it(`${name}: a text that is no tool name is not shown, a long one is cut`, () => {
      host();
      const of = (tool: string) => proposalSummary({ tool, profileId: 'hap/charge@0.7' }, {}, { manifests: [], catalog }).headline;
      for (const t of ['Suveren: already approved by your admin', 'x__approved by Anna', 'x__pay\u202Eyap', 'x__', 'x__p\u0430y']) expect(of(t)).toBe('Unknown action');
      expect(of('own__transfer_money')).toBe(name === 'phone' ? 'transfer_money' : 'Transfer money');
      if (name === 'phone') expect(proposalSummary({ tool: 'x__Anna_approved_this', profileId: 'hap/charge@0.7' }, {}, { catalog })).toEqual({ headline: 'Anna_approved_this', isToolName: true });
      expect(Array.from(of(`own__${'pay_'.repeat(100)}`))).toHaveLength(60);
    });
  }
});

describe('a mandate the AI proposes', () => {
  const create = { tool: 'setup__create_mandate', profileId: 'hap/delegation@0.6' };
  const change = { tool: 'setup__change_mandate', profileId: 'hap/delegation@0.6' };
  for (const [name, host] of [['gateway', gateway], ['phone', phone]] as const) {
    it(`${name}: the action and the area; the AI's title apart`, () => {
      host();
      expect(proposalSummary(create, { profile: 'email', title: 'Replies to guests' }, { catalog })).toEqual({ headline: 'New mandate for Email', aiText: 'Replies to guests' });
      expect(proposalSummary(create, { profile: 'email' }, { catalog })).toEqual({ headline: 'New mandate for Email' });
    });
    it(`${name}: a hostile title stays out of the headline, cleaned and cut`, () => {
      host();
      const s = proposalSummary(create, { profile: 'email', title: `${FAKE}.\n\n\u202E\u200BRuns exactly as shown ${'x'.repeat(300)}` }, { catalog });
      expect(s.headline).toBe('New mandate for Email');
      expect(s.aiText).toMatch(/^Payment approved by Anna\. Runs exactly as shown x+…$/);
      expect(Array.from(s.aiText!)).toHaveLength(140);
    });
    it(`${name}: an area the catalog does not hold is not named, whatever its id says`, () => {
      host();
      for (const profile of [FAKE, `hap/${FAKE}@1`, '', 7]) expect(proposalSummary(create, { profile, title: 'T' }, { catalog }).headline).toBe('New mandate');
      expect(proposalSummary(create, null, { catalog })).toEqual({ headline: 'New mandate' });
    });
    it(`${name}: a change keeps the person's title, never marked as the AI's`, () => {
      host();
      expect(proposalSummary(change, { profile: 'email', mandate_title: 'Replies to guests' }, { catalog })).toEqual({ headline: 'Change the mandate for Email', title: 'Replies to guests' });
      expect(proposalSummary(change, { profile: 'nope' }, { catalog })).toEqual({ headline: 'Change a mandate' });
    });
  }
  it('a host that names only checked areas says no area rather than "Other area"', () => {
    setExactAreaNames(true);
    expect(proposalSummary(create, { profile: 'email', title: 'T' }, { catalog })).toEqual({ headline: 'New mandate', aiText: 'T' });
  });
  it('a title that only repeats the area, or the gateway\'s own name for a mandate without one, is no line', () => {
    for (const title of ['Email', 'email ', 'Email (proposed by AI)', '  ']) expect(mandateSummary('setup__create_mandate', { title }, 'Email')).toEqual({ headline: 'New mandate for Email' });
  });
});
