// @vitest-environment jsdom
/**
 * App-level tests: the real Home / Requests screen with the real drivers, over test-kit's fake Authority Server and fake passkey (the touch).
 * They play the flows of the owner's phone test: an AI mandate proposal, the give the computer prepares for it, the touch, the receipt.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import { Home } from './App';
import { appWorld, REQUEST_ID, type AppWorld } from './lib/app-world';

// Node's own (experimental) localStorage shadows jsdom's and has no methods without a file: a plain in-memory one, set before any import.
vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Host({ w, onEnded }: { w: AppWorld; onEnded?: () => void }) {
  const [tab, setTab] = useState<'requests' | 'devices' | 'admit'>('requests');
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
  await waitFor(() => expect(text('approval-position')).toMatch(/of [2-9]/), OPT);
  for (let i = 0; i < 4 && !text('give-title').includes(n) && tid('approval-prev') && !(tid('approval-prev') as HTMLButtonElement).disabled; i++) {
    fireEvent.click(screen.getByTestId('approval-prev'));
    await act(async () => { await sleep(50); });
  }
  await waitFor(() => expect(text('give-title')).toContain(n), OPT);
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
    expect(text('give-title')).toContain('mandate-g-0001');
    expect(['checking', 'sending']).toContain(giveStep());
    // a list read now sees the grant stored: the give is gone from the server's list and its request is out of the open list
    await foreground();
    expect(text('give-title')).toContain('mandate-g-0001');
    await w.receipt('mandate-g-0001');
    await waitFor(() => expect(giveStep()).toBe('signed'), OPT);
    await act(async () => { await sleep(700); });
    expect(giveStep()).toBe('signed');
    expect(text('give-title')).toContain('mandate-g-0001');
    expect(w.as.postedGrants).toHaveLength(1);
  });
});

describe('F2: a card the person is working on is never pulled away by a give for another request', () => {
  it('typing an Ask-for-changes note on the ordinary request: a give for a new AI mandate waits its turn', async () => {
    const w = await appWorld();
    render(<Host w={w} />);
    await waitFor(() => expect(tid('btn-change-needed')).not.toBeNull(), OPT);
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

describe('F3: a mandate given on this phone does not come back as an open request after a restart', () => {
  it('the server still lists the proposal and the give is refused because the grant is stored: shown as given, not as a request', async () => {
    const w = await appWorld({ listGranted: true });
    w.addMandateProposal('prop_mand0001');
    await w.prepareGive({ mandateId: 'mandate-g-0001', proposalId: 'prop_mand0001' });
    const first = render(<Host w={w} />);
    await showGive();
    fireEvent.click(screen.getByTestId('btn-give'));
    await waitFor(() => expect(w.as.postedGrants).toHaveLength(1), OPT);
    first.unmount();
    // the app was closed (or locked) before anything else ran: a new start knows nothing of what was given here
    render(<Host w={w} />);
    await waitFor(() => expect(tid('given-here')).not.toBeNull(), OPT);
    expect(tid('give-card')).toBeNull();
    expect(screen.queryAllByTestId('approval-row').map((r) => r.textContent).join(' ')).not.toContain('mandate');
    expect(text('approval-position')).not.toContain('of 2');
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
