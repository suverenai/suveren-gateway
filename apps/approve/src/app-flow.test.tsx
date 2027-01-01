// @vitest-environment jsdom
/**
 * App-level tests: the real Home / Requests screen with the real drivers, over test-kit's fake Authority Server and fake passkey (the touch).
 * They play the flows of the owner's phone test: an AI mandate proposal, the give the computer prepares for it, the touch, the receipt.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import { Home, type HomeTab } from './App';
import { appWorld, REQUEST_ID, type AppWorld } from './lib/app-world';

// Node's own (experimental) localStorage shadows jsdom's and has no methods without a file: a plain in-memory one, set before any import.
vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Host({ w, onEnded }: { w: AppWorld; onEnded?: () => void }) {
  const [tab, setTab] = useState<HomeTab>('requests');
  return <Home rt={w.appRt} tab={tab} setTab={setTab} persistent={true} updated={false} onEnded={onEnded ?? (() => undefined)} onRemovedSelf={() => undefined} openRequest={null} onOpened={() => undefined} />;
}
const tid = (id: string) => screen.queryByTestId(id);
afterEach(() => { cleanup(); vi.useRealTimers(); });
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

const text = (id: string) => (tid(id)?.textContent ?? '').replace(/\s+/g, ' ');
const giveStep = () => tid('give-card')?.getAttribute('data-step') ?? null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const foreground = async () => { await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await sleep(600); }); };
const OPT = { timeout: 8000 };
/** The panel opens on whatever was read first (and stays on it); the give is one step away at most. */
const showGive = async (n = 'mandate-g-0001') => {
  await waitFor(() => {
    if (!text('mandate-title').includes(n)) {
      const prev = tid('approval-prev') as HTMLButtonElement | null;
      if (prev && !prev.disabled) fireEvent.click(prev);
    }
    expect(text('mandate-title')).toContain(n);
  }, OPT);
};
vi.setConfig({ testTimeout: 30_000 });

describe('app harness', () => {
  it('opens the waiting give in the panel, with the ordinary request behind it', async () => {
    const w = await appWorld();
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    render(<Host w={w} />);
    await showGive();
    expect(giveStep()).toBe('review');
  });
});

describe('F1: the give being signed is never swapped, whatever the list reads say', () => {
  it('its Signed result stays on screen while a second give waits (no other give is opened over it), and the grant is the first one', async () => {
    const w = await appWorld();
    w.addMandateProposal('prop_mand0001');
    w.addMandateProposal('prop_mand0002');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    await w.prepareGive({ mandateId: 'mandate-g-0002', proposalId: 'prop_mand0002' });
    render(<Host w={w} />);
    await showGive();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(w.as.postedGrants).toHaveLength(1), OPT);
    // the server stopped listing the give; the 2 s reads run meanwhile: the card stays this give, "Signing…"
    await act(async () => { await sleep(2600); });
    expect(text('mandate-title')).toContain('mandate-g-0001');
    expect(['checking', 'sending']).toContain(giveStep());
    // a list read now sees the grant stored: the give is gone from the server's list and its request is out of the open list
    await foreground();
    expect(text('mandate-title')).toContain('mandate-g-0001');
    await w.receipt('mandate-g-0001');
    await waitFor(() => expect(giveStep()).toBe('signed'), OPT);
    await act(async () => { await sleep(700); });
    expect(giveStep()).toBe('signed');
    expect(text('mandate-title')).toContain('mandate-g-0001');
    expect(w.as.postedGrants).toHaveLength(1);
  });
});

describe('F2: a card the person is working on is never pulled away by a give for another request', () => {
  it('typing an Ask-for-changes note on the ordinary request: a give for a new AI mandate waits its turn', async () => {
    const w = await appWorld();
    render(<Host w={w} />);
    // The arguments are opened only after the checks passed (S3 review), so the buttons first show while the content is still being opened.
    await waitFor(() => expect(tid('btn-change-needed')).not.toBeNull(), OPT);
    await act(async () => { await sleep(500); });
    await waitFor(() => { expect(tid('proposal-decrypting')).toBeNull(); expect(tid('btn-change-needed')).not.toBeNull(); }, OPT);
    fireEvent.click(screen.getByTestId('btn-change-needed'));
    const note = (await screen.findByTestId('change-note')) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'Please make it smaller' } });
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    await foreground();
    await act(async () => { await sleep(2500); });
    expect(tid('give-card')).toBeNull();
    expect((screen.getByTestId('change-note') as HTMLTextAreaElement).value).toBe('Please make it smaller');
  });
});

describe('a card that opens by itself is not use of the session (plan 6.2)', () => {
  it('reading the request that the panel opens on its own never counts as the person\'s use', async () => {
    const w = await appWorld();
    // (the first list read when the app opens is the person's own action and counts; the card the panel opens by itself must not)
    const read = vi.spyOn(w.rt.reader, 'get');
    render(<Host w={w} />);
    await waitFor(() => expect(tid('btn-change-needed')).not.toBeNull(), OPT);
    expect(read).toHaveBeenCalled();
    expect(read.mock.calls.map((c) => c[1])).not.toContain(true);
  });
});

describe('a person\'s action is used up by the card it opened', () => {
  it('tapping a request that is already read does not make the next card that opens by itself count as use', async () => {
    const w = await appWorld();
    const read = vi.spyOn(w.rt.reader, 'get');
    render(<Host w={w} />);
    await waitFor(() => expect(tid('btn-change-needed')).not.toBeNull(), OPT);
    // Later, then the person taps the request (already read: nothing is read again)
    fireEvent.click(screen.getByTestId('approval-later'));
    const row = await screen.findByTestId('approval-row');
    fireEvent.click(row.querySelector('button')!);
    await waitFor(() => expect(tid('approval-card')).not.toBeNull(), OPT);
    // that request goes away and a new AI mandate arrives: its card opens by itself
    w.removeProposal(REQUEST_ID);
    w.addMandateProposal('prop_mand0009');
    read.mockClear();
    await foreground();
    await waitFor(() => expect(read.mock.calls.some((c) => c[0] === 'prop_mand0009')).toBe(true), OPT);
    expect(read.mock.calls.filter((c) => c[0] === 'prop_mand0009').map((c) => c[1])).not.toContain(true);
  });
});

describe('a timer that closes a give never closes another one', () => {
  it('after Signed, another give opened within the 1.5 s is still open and keeps what the person typed', async () => {
    const w = await appWorld();
    w.addMandateProposal('prop_mand0001');
    w.addMandateProposal('prop_mand0002');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    await w.prepareGive({ mandateId: 'mandate-g-0002', proposalId: 'prop_mand0002' });
    render(<Host w={w} />);
    await showGive();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(w.as.postedGrants).toHaveLength(1), OPT);
    await w.receipt('mandate-g-0001');
    await waitFor(() => expect(giveStep()).toBe('signed'), OPT);
    // Later, then the second give from the list, before the Signed timer runs out
    fireEvent.click(screen.getByTestId('approval-later'));
    const rows = await screen.findAllByTestId('give-row');
    fireEvent.click(rows.find((r) => r.getAttribute('data-key')?.includes('mandate-g-0002'))!.querySelector('button')!);
    await waitFor(() => expect(text('mandate-title')).toContain('mandate-g-0002'), OPT);
    fireEvent.click(screen.getByTestId('btn-change-needed'));
    fireEvent.change(await screen.findByTestId('change-note'), { target: { value: 'typed' } });
    await act(async () => { await sleep(2000); });
    expect(text('mandate-title')).toContain('mandate-g-0002');
    expect((screen.getByTestId('change-note') as HTMLTextAreaElement).value).toBe('typed');
  });
});

describe('the request is closed as replaced only once the computer\'s receipt was seen', () => {
  const closes = (read: { mock: { calls: unknown[][] } }) => read.mock.calls.filter((c) => c[0] === 'prop_mand0001' && c[1] === true).length;
  it('not received yet: nothing is closed (no mandate exists); the receipt arriving later closes it once', async () => {
    const w = await appWorld({ quickReceipts: true });
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    const read = vi.spyOn(w.rt.reader, 'get');
    render(<Host w={w} />);
    await showGive();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(giveStep()).toBe('not_received'), OPT);
    await act(async () => { await sleep(800); });
    expect(closes(read)).toBe(0);
    // the computer's receipt shows up and the person checks again: now it is closed, once
    await w.receipt('mandate-g-0001');
    fireEvent.click(await screen.findByRole('button', { name: /check again/i }));
    await waitFor(() => expect(giveStep()).toBe('signed'), OPT);
    await waitFor(() => expect(closes(read)).toBe(1), OPT);
    await act(async () => { await sleep(500); });
    expect(closes(read)).toBe(1);
  });
});

describe('a mandate given on this phone is no longer counted by the notice or the icon (0.50.0: icon said 2, one waited)', () => {
  it('the proposal id is recorded as done the moment the grant is posted, before the Authority Server stops listing it', async () => {
    const w = await appWorld();
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    render(<Host w={w} />);
    await showGive();
    expect(await w.rt.kv.get('push:done')).toBeUndefined();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(w.as.postedGrants).toHaveLength(1), OPT);
    await waitFor(async () => expect(await w.rt.kv.get('push:done')).toContain('prop_mand0001'), OPT);
  });

  // A give's proposal id is not authenticated: a give may name any id. Only an own AI mandate proposal of the CURRENT list is recorded.
  it('a give naming an ordinary request of the list (not an AI mandate proposal) marks nothing as done', async () => {
    const w = await appWorld();
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: REQUEST_ID });
    render(<Host w={w} />);
    await showGive();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(w.as.postedGrants).toHaveLength(1), OPT);
    await act(async () => { await sleep(1500); });
    expect(await w.rt.kv.get('push:done')).toBeUndefined();
  });
});

describe('the card a decision is out on stays the same card (release 0.58.0 walk, finding 5)', () => {
  it('a list read that no longer has the request while its answer is awaited: the same card shows the result, never "already decided"', async () => {
    const w = await appWorld();
    // The Authority Server's answer to the decision is held back until the test lets it go; a list read lands meanwhile.
    let posted = false;
    let release: () => void = () => undefined;
    const answer = new Promise<void>((r) => { release = r; });
    const call = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => {
      if (m === 'POST' && /^\/api\/proposals\/[^/]+\/(approve|resolve)$/.test(p.split('?')[0])) {
        const r = await call(m, p, o);
        posted = true;
        await answer;
        return r;
      }
      return call(m, p, o);
    };
    render(<Host w={w} />);
    await waitFor(() => expect(tid('btn-approve')).not.toBeNull(), OPT);
    const card = tid('approval-card');
    await waitFor(() => { const b = tid('btn-approve'); if (b) fireEvent.click(b); expect(posted).toBe(true); }, OPT);
    // The approval is in: the server stops listing the request for this person, and the list is read before the answer arrives.
    w.removeProposal(REQUEST_ID);
    await foreground();
    expect(tid('approval-card')).toBe(card);
    release();
    await waitFor(() => expect(text('approval-panel')).toMatch(/Approved/), OPT);
    // The card that sent the decision is the one that shows the result; it never says the request was decided elsewhere.
    await act(async () => { await sleep(5600); });
    expect(document.body.textContent ?? '').not.toContain('already decided');
  });
});
