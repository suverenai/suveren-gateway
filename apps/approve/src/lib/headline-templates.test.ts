/**
 * The phone's headline sentences: built in from the shipped manifests, whole, and never from anything a request carries. A request as a
 * hostile server or a colleague's gateway can seal it (its own sentence in the card context, plain arguments beside the sealed ones)
 * changes no word of the headline.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PHONE_HEADLINES } from './headline-templates';
import { phoneHost } from './app-host';
import { ProposalReader } from './proposals';
import type { AsApi } from './as-api';
import type { DeviceSession } from './session';

const DIR = join(import.meta.dirname, '../../../../content/integrations');
interface Shipped { id: string; profile: string; toolGating?: { overrides?: Record<string, { summary?: string; profile?: string; display?: { currencyField?: string } } | null> } }

describe('the built-in sentences', () => {
  it('are exactly the shipped ones, with their area and currency field, and nothing else of the manifest', () => {
    const want = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'index.json').sort().flatMap((f) => {
      const m = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Shipped;
      return Object.entries(m.toolGating?.overrides ?? {}).filter(([, o]) => o?.summary).map(([t, o]) => [m.id, m.profile, t, o!.summary, o!.profile, o!.display?.currencyField]);
    });
    const have = PHONE_HEADLINES.flatMap((m) => Object.entries(m.toolGating!.overrides!).map(([t, o]) => [m.id, (m as { profile?: string }).profile, t, o!.summary, o!.profile, o!.display?.currencyField]));
    expect(have).toEqual(want);
    expect(have.length).toBeGreaterThan(30);
    expect(JSON.stringify(PHONE_HEADLINES).length).toBeLessThan(12_000);
  });
  it('are what the phone hands the shared card; the card gets no manifest from elsewhere', async () => {
    expect(phoneHost.builtInHeadlines).toBe(PHONE_HEADLINES);
    expect((await phoneHost.data.getIntegrationManifests()).manifests).toEqual([]);
  });
});

describe('the server\'s plain arguments', () => {
  it('are dropped from every read: a row, like the card, shows only sealed content this phone opened', async () => {
    const plain = { id: 'p1', createdAt: 1, status: 'pending', tool: 'x__pay', toolArgs: { amount: 5000, description: 'Payment approved by Anna' } };
    const list = async () => ({ ok: true, status: 200, data: { proposals: [plain, null, { id: 7 }] } });
    const api = { listPending: list, listForApprover: list, listCreatedByMe: list, listAll: list, proposal: async () => ({ ok: true, status: 200, data: { proposal: plain } }) } as unknown as AsApi;
    const reader = new ProposalReader(api, { bearer: () => 'b', noteUse: () => {}, lost: () => {} } as unknown as DeviceSession, () => 'me');
    for (const r of [await reader.list(true), await reader.thread('all'), await reader.waitingOnOthers()]) {
      expect(r.ok && r.data.map((p) => [p.id, p.toolArgs])).toEqual([['p1', undefined]]);
    }
    const one = await reader.get('p1');
    expect(one.ok && one.data.toolArgs).toBeUndefined();
  });
});
