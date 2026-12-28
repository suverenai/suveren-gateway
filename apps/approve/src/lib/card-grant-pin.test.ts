/**
 * B2 (gateway 1.0, gate G5): the approval card refuses an older grant of a mandate once this phone has verified a newer one, on the
 * card the person opens AND on the decider's fresh check right before it signs. A server that withholds the owner's newest change
 * (narrower limits, a revoke-and-replace) cannot make the phone approve under the older, still-verifying grant.
 * Real: hap-core's grant check and signatures, the phone's pin store. Stood in: the server, which serves an older grant after a newer one.
 */
import { describe, it, expect } from 'vitest';
import { checkCard, type ReadyCard } from './card-checks';
import type { DecideError } from './decide';
import { cardWorld, signGrant, PROPOSAL_ID, MANDATE_ID } from './card-world';

type World = Awaited<ReturnType<typeof cardWorld>>;
const check = (w: World) => checkCard(w.rt.checks, w.as.byId.get(PROPOSAL_ID) as never);
const reason = async (w: World) => { const c = await check(w); return c.ok ? 'ok' : c.reason; };
const row = (w: World) => ({ ...(w.as.byId.get(PROPOSAL_ID) as object) }) as never;

async function withChange(): Promise<{ w: World; v1: unknown[] }> {
  const w = await cardWorld();
  const v1 = [...w.as.grants.get(MANDATE_ID)!];
  w.as.grants.get(MANDATE_ID)!.push(await signGrant(w.rt, w.payload as never, { op: 'change' }, 2));
  return { w, v1 };
}

describe('the approval card keeps the newest grant version (B2)', () => {
  it('after the card verified version 2, a server that serves only version 1 gets no buttons', async () => {
    const { w, v1 } = await withChange();
    expect(await reason(w)).toBe('ok');
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(2);
    w.as.grants.set(MANDATE_ID, v1 as never);
    expect(await reason(w)).toBe('mandate_not_granted');
    expect(await w.rt.accounts.grantPin(MANDATE_ID), 'the pin did not move down').toBe(2);
  });

  it('the decider\'s fresh check before it signs refuses the older grant too: nothing is sent', async () => {
    const { w, v1 } = await withChange();
    const c = await check(w);
    if (!c.ok) throw new Error(`not ready: ${c.reason}`);
    const ready: ReadyCard = c.ready;
    w.as.grants.set(MANDATE_ID, v1 as never);
    const e = await w.rt.decider.decide(row(w), ready, 'approve').catch((x: Error) => x);
    expect((e as DecideError).code).toBe('mandate_not_granted');
    expect(w.as.calls.some((x) => x.method === 'POST' && /\/(resolve|approve)$/.test(x.path))).toBe(false);
  });

  it('a phone that has never verified this mandate takes the grant the server shows (the accepted reset; the gateway keeps its own pin)', async () => {
    const w = await cardWorld();
    expect(await reason(w)).toBe('ok');
    expect(await w.rt.accounts.grantPin(MANDATE_ID)).toBe(1);
  });
});
