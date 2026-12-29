/**
 * use-proposal-content.ts — PE1: the pure/async parts (no React) that don't
 * need a component to exercise. `useProposalContent`/`useDecryptedNote`
 * (the hooks) wrap these with `useState`/`useEffect` and are exercised via
 * the cards that call them (ApprovalBody, ActionCard) — this repo has no
 * React Testing Library, so hooks themselves are not unit-tested here, same
 * as every other hook in this codebase.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { resolveAddedLine, decryptProposalArgs, openProposalArgs, missingRecipients, contentHashForDecision, decisionButtonsVisible, noteRecipients } from './use-proposal-content';
import { computeContentHashBrowser } from './content-hash';
import type { Proposal } from '../types';
import { configureApprovalHost, type ApprovalHost } from '../host';

// The card's decrypt goes through the configured host. These tests stand in for the gateway's
// host: it posts the sealed payload to the control plane's decrypt route (fetch is stubbed per test).
configureApprovalHost({
  data: {
    async decryptProposalContent(wire: unknown) {
      const res = await fetch('/api/decrypt-proposal-content', { method: 'POST', body: JSON.stringify(wire) });
      if (!res.ok) throw new Error(`decrypt failed: ${res.status}`);
      return res.json();
    },
  },
} as unknown as ApprovalHost);

describe('missingRecipients (G4)', () => {
  it('empty for a legacy row (no content at all)', () => {
    expect(missingRecipients({ content: undefined, createdBy: 'owner', pendingApprovers: ['bob'] })).toEqual([]);
  });

  it('empty when every named recipient has a key wrap', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { owner: { ct: 'a', enc: 'b' }, bob: { ct: 'a', enc: 'b' } }, hash: 'sha256:x' },
      createdBy: 'owner',
      pendingApprovers: ['bob'],
    };
    expect(missingRecipients(proposal)).toEqual([]);
  });

  it('names the owner and/or approvers missing a key wrap', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { bob: { ct: 'a', enc: 'b' } }, hash: 'sha256:x' },
      createdBy: 'owner',
      pendingApprovers: ['bob', 'carol'],
    };
    expect(missingRecipients(proposal)).toEqual(['owner', 'carol']);
  });

  it('v0.8 envelope: readers wrapped by DID are not "missing" because the roster holds account ids', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { 'did:key:anna': { ct: 'a', enc: 'b' }, 'did:key:ben': { ct: 'a', enc: 'b' } }, readers: ['did:key:anna', 'did:key:ben'], unreadable: [], hash: 'sha256:x' },
      createdBy: 'anna-id',
      pendingApprovers: ['ben-id'],
    };
    expect(missingRecipients(proposal)).toEqual([]);
  });

  it('v0.8 envelope: names exactly the signed readers the gateway could not wrap', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { 'did:key:anna': { ct: 'a', enc: 'b' } }, readers: ['did:key:anna'], unreadable: ['did:key:ben'], hash: 'sha256:x' },
      createdBy: 'anna-id',
      pendingApprovers: ['ben-id'],
    };
    expect(missingRecipients(proposal)).toEqual(['did:key:ben']);
  });

  it('dedupes when createdBy also appears in pendingApprovers', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' },
      createdBy: 'owner',
      pendingApprovers: ['owner'],
    };
    expect(missingRecipients(proposal)).toEqual(['owner']);
  });
});

describe('decryptProposalArgs', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a legacy row returns toolArgs as is — never touches the network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await decryptProposalArgs({ toolArgs: { to: 'x@example.com' }, content: undefined });
    expect(result).toEqual({ to: 'x@example.com' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns null (never throws) for a proposal with neither field', async () => {
    const result = await decryptProposalArgs({ toolArgs: undefined, content: undefined });
    expect(result).toBeNull();
  });

  it('an encrypted row decrypts via the CP route and parses the JSON', async () => {
    const toolArgs = { to: 'customer@example.com', amount: 42 };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(url).toContain('/api/decrypt-proposal-content');
      return new Response(JSON.stringify({ plaintext: JSON.stringify(toolArgs) }), { status: 200 });
    }));
    const result = await decryptProposalArgs({
      toolArgs: undefined,
      content: { v: 1, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' },
    });
    expect(result).toEqual(toolArgs);
  });

  it('returns null (never throws) when this device cannot decrypt it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'No key wrap' }), { status: 403 })));
    const result = await decryptProposalArgs({
      toolArgs: undefined,
      content: { v: 1, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' },
    });
    expect(result).toBeNull();
  });
});

describe('decisionButtonsVisible (decision 10 — no Approve on an unreadable card)', () => {
  it('visible once settled and readable', () => {
    expect(decisionButtonsVisible({ loading: false, readable: true })).toBe(true);
  });

  it('hidden while still loading, even though nothing has failed yet (no false negative, but no false positive either)', () => {
    expect(decisionButtonsVisible({ loading: true, readable: true })).toBe(false);
    expect(decisionButtonsVisible({ loading: true, readable: false })).toBe(false);
  });

  it('hidden once settled and unreadable — "no Approve button: nothing can be approved that this device cannot show you"', () => {
    expect(decisionButtonsVisible({ loading: false, readable: false })).toBe(false);
  });
});

describe('noteRecipients (G5 — exactly who can already read the proposal, plus self)', () => {
  it('an encrypted row: exactly the userIds in content.keys, plus the deciding gateway\'s own user', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { submitter: { ct: 'a', enc: 'b' }, owner: { ct: 'a', enc: 'b' } }, hash: 'sha256:x' },
      createdBy: undefined,
      pendingApprovers: undefined,
    };
    expect(new Set(noteRecipients(proposal, 'decider'))).toEqual(new Set(['submitter', 'owner', 'decider']));
  });

  it('a "personal" proposal — exactly one recipient in content.keys, who is also the decider: no duplicate, no extra', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { alice: { ct: 'a', enc: 'b' } }, hash: 'sha256:x' },
      createdBy: undefined,
      pendingApprovers: undefined,
    };
    expect(noteRecipients(proposal, 'alice')).toEqual(['alice']);
  });

  it('never falls back to pendingDomains — only content.keys or (legacy) createdBy/pendingApprovers', () => {
    const proposal = {
      content: { v: 1 as const, alg: 'x', ciphertext: 'ct', keys: { submitter: { ct: 'a', enc: 'b' } }, hash: 'sha256:x' },
      createdBy: undefined,
      pendingApprovers: undefined,
    };
    // Even if a caller mistakenly had a domain name lying around, this
    // function's signature doesn't accept pendingDomains at all — content.keys wins.
    expect(noteRecipients(proposal, 'decider')).toEqual(expect.arrayContaining(['submitter', 'decider']));
    expect(noteRecipients(proposal, 'decider')).not.toContain('finance-domain-owner');
  });

  it('a legacy row (no content) falls back to createdBy + pendingApprovers + self, deduped', () => {
    const proposal = { content: undefined, createdBy: 'owner', pendingApprovers: ['bob', 'owner'] };
    expect(new Set(noteRecipients(proposal, 'bob'))).toEqual(new Set(['owner', 'bob']));
  });

  it('a legacy row with neither createdBy nor pendingApprovers still includes self', () => {
    const proposal = { content: undefined, createdBy: undefined, pendingApprovers: undefined };
    expect(noteRecipients(proposal, 'decider')).toEqual(['decider']);
  });
});

describe('contentHashForDecision', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('matches computeContentHashBrowser over the decrypted toolArgs', async () => {
    const toolArgs = { to: 'a@example.com', amount: 5 };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ plaintext: JSON.stringify(toolArgs) }), { status: 200 })));
    const proposal: Pick<Proposal, 'toolArgs' | 'content'> = {
      toolArgs: undefined,
      content: { v: 1, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' },
    };
    const hash = await contentHashForDecision(proposal);
    expect(hash).toBe(await computeContentHashBrowser('jcs', toolArgs));
  });

  it('is undefined (never a guess) when this device cannot decrypt it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'No key wrap' }), { status: 403 })));
    const hash = await contentHashForDecision({ toolArgs: undefined, content: { v: 1, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' } });
    expect(hash).toBeUndefined();
  });
});

describe('plain toolArgs beside sealed content (H1: a server that shows one thing and seals another)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const sealed = { v: 1, alg: 'x', ciphertext: 'ct', keys: {}, hash: 'sha256:x' } as never;
  const open = (real: object) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ plaintext: JSON.stringify(real) }), { status: 200 })));

  it('sealed content wins: the server\'s plain copy is never what is shown or hashed when it is the same, and never returned when it differs', async () => {
    open({ to: 'anna@example.com', amount: 10 });
    expect(await openProposalArgs({ toolArgs: { to: 'anna@example.com', amount: 10 }, content: sealed })).toEqual({ args: { to: 'anna@example.com', amount: 10 }, mismatch: false, addedLine: null, contextUnverified: true });
    // key order does not matter (the fingerprint is over the canonical form)
    expect((await openProposalArgs({ toolArgs: { amount: 10, to: 'anna@example.com' }, content: sealed })).mismatch).toBe(false);
    // the server shows "10 EUR to Anna" while the sealed content says another amount to another person
    open({ to: 'mallory@example.com', amount: 10000 });
    expect(await openProposalArgs({ toolArgs: { to: 'anna@example.com', amount: 10 }, content: sealed })).toEqual({ args: null, mismatch: true });
  });

  it('with the sealed content unreadable, the plain copy is NOT used as a fallback', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
    expect(await openProposalArgs({ toolArgs: { to: 'anna@example.com' }, content: sealed })).toEqual({ args: null, mismatch: false });
  });

  it('the decision\'s fingerprint follows: nothing is hashed for a mismatching row, and the opened content (not the plain copy) is hashed otherwise', async () => {
    open({ to: 'mallory@example.com' });
    expect(await decryptProposalArgs({ toolArgs: { to: 'anna@example.com' }, content: sealed })).toBeNull();
    expect(await contentHashForDecision({ toolArgs: { to: 'anna@example.com' }, content: sealed })).toBeUndefined();
    open({ to: 'anna@example.com' });
    expect(await contentHashForDecision({ toolArgs: { to: 'anna@example.com' }, content: sealed })).toBe(await computeContentHashBrowser('jcs', { to: 'anna@example.com' }));
  });

  it('a legacy row (no sealed content) still uses its plain toolArgs', async () => {
    expect(await openProposalArgs({ toolArgs: { to: 'x@example.com' }, content: undefined })).toEqual({ args: { to: 'x@example.com' }, mismatch: false });
  });
});

describe('resolveAddedLine: the card shows the line for every mandate version', () => {
  const LINE = { field: 'memo', text: '-- Sent by an AI agent via Suveren. Ticket: https://as.example.test/t/(number after approval)' };
  it('a v0.7-style proposal (sealed, no context) still shows the line the gateway reports', async () => {
    const opened = await openProposalArgs({ content: { v: 1, alg: 'x', ciphertext: 'c', keys: {}, hash: 'h' } as never }, async () => ({ plaintext: '{"memo":"Hello"}' }));
    expect(opened.addedLine).toBeNull();
    const asked: string[] = [];
    const line = await resolveAddedLine({ id: 'prop-7' }, opened.addedLine, async (id) => { asked.push(id); return LINE; });
    expect(line).toEqual(LINE);
    expect(asked).toEqual(['prop-7']);
  });
  it('a line already in the sealed context wins; the gateway is not asked', async () => {
    const load = vi.fn(async () => LINE);
    expect(await resolveAddedLine({ id: 'p' }, { field: 'memo', text: 'from context' }, load)).toEqual({ field: 'memo', text: 'from context' });
    expect(load).not.toHaveBeenCalled();
  });
  it('no line when the gateway has none, cannot be asked, or answers badly', async () => {
    expect(await resolveAddedLine({ id: 'p' }, null, async () => null)).toBeNull();
    expect(await resolveAddedLine({ id: 'p' }, null, async () => { throw new Error('down'); })).toBeNull();
    expect(await resolveAddedLine({ id: 'p' }, null, async () => ({ field: '', text: 'x' }))).toBeNull();
    expect(await resolveAddedLine({}, null, async () => LINE)).toBeNull();
  });
});

describe('security review A3-2 (re-run): the server\'s execution context against the sealed content', () => {
  const sealedWire = { ciphertext: 'x', keys: { me: { ct: 'a', enc: 'b' } } } as never;
  const context = { display: null, linked_record: null, gateway_version: 't', execution_mapping: { amount: 'amount' } };
  const open = (real: object) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ plaintext: JSON.stringify(real), context }), { status: 200 })));

  it('a server that carries amount 50 beside sealed 5000 gets nothing approved', async () => {
    open({ amount: 5000 });
    const r = await openProposalArgs({ content: sealedWire, executionContext: { amount: 50 } });
    expect(r.args).toBeNull();
    expect(r.mismatch).toBe(true);
  });

  it('matching values are returned verified', async () => {
    open({ amount: 5000 });
    const r = await openProposalArgs({ content: sealedWire, executionContext: { amount: 5000 } });
    expect(r.executionContext).toEqual({ amount: 5000 });
    expect(r.mismatch).toBe(false);
  });
});
