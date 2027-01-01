// @vitest-environment jsdom
/**
 * A phone session the Authority Server ended, seen on a READ (owner decision B3, 2026-12-30): after an hour without a write the
 * server answers every call, reads included, `401 SESSION_EXPIRED`. The app then shows the open screen with "The app closed itself
 * after a break." at once, on every tab: no error, no request left on screen, and no more reads with the ended session.
 *
 * The real Home screen and drivers over test-kit's fake Authority Server (as app-flow.test.tsx); the shell's own step on `onEnded`
 * (`locked(null, true)`: the open screen, ended) is played by the host below.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import { Home, useSessionWatch, type HomeTab } from './App';
import { OpenSessionScreen } from './screens/OpenSession';
import { P } from './texts';
import { appWorld, type AppWorld } from './lib/app-world';
import type { PushControl } from './lib/push';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { cleanup(); });

const OPT = { timeout: 8000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const foreground = async () => { await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await sleep(600); }); };

/** The shell's two views that matter here: Home, and after `onEnded` the open screen saying the app closed itself. */
function Shell({ w, onEndedCalls }: { w: AppWorld; onEndedCalls: { n: number } }) {
  const [tab, setTab] = useState<HomeTab>('requests');
  const [ended, setEnded] = useState(false);
  if (ended) return <div data-testid="open-screen"><OpenSessionScreen busy={false} error={null} ended onOpen={() => undefined} /></div>;
  return <Home rt={w.appRt} tab={tab} setTab={setTab} persistent={true} updated={false} onEnded={() => { onEndedCalls.n++; setEnded(true); }} onRemovedSelf={() => undefined} openRequest={null} onOpened={() => undefined} />;
}

/** From now on the server answers every call made with the session's bearer as the real one does after the idle hour. */
function endSessionAtServer(w: AppWorld): { reads: string[] } {
  const seen = { reads: [] as string[] };
  const call = w.as.call.bind(w.as);
  w.as.call = async (m, p, o) => {
    if (o?.bearer) {
      if (m === 'DELETE' && p === '/api/devices/session') return { status: 200, body: { ended: true } };
      if (m === 'GET') seen.reads.push(p);
      return { status: 401, body: { approved: false, errors: [{ code: 'SESSION_EXPIRED', message: 'the phone session ended; check again to continue' }], error: 'the phone session ended; check again to continue' } };
    }
    return call(m, p, o);
  };
  return seen;
}

async function expectOpenScreenOnly(calls: { n: number }) {
  await waitFor(() => expect(screen.queryByTestId('open-screen')).not.toBeNull(), OPT);
  expect(screen.getByTestId('open-screen').textContent).toContain(P.openEnded);
  expect(screen.queryByTestId('approval-card')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.body.textContent).not.toContain(P.listFailed);
  expect(document.body.textContent).not.toContain('SESSION_EXPIRED');
  expect(calls.n).toBeGreaterThan(0);
}

describe('a read the server refuses because the phone session ended (B3)', () => {
  it('the Requests tab, with a request open: the next refresh shows the open screen, ended, and nothing of the request', async () => {
    const w = await appWorld();
    const calls = { n: 0 };
    render(<Shell w={w} onEndedCalls={calls} />);
    await waitFor(() => expect(screen.queryByTestId('btn-approve')).not.toBeNull(), OPT);
    const seen = endSessionAtServer(w);
    await foreground();
    await expectOpenScreenOnly(calls);
    // No retry with the ended session.
    const after = seen.reads.length;
    await act(async () => { await sleep(2000); });
    expect(seen.reads.length).toBe(after);
    expect(w.appRt && (w.appRt as { session: { bearer(): string | null } }).session.bearer()).toBeNull();
  });

  it('the Tickets tab: its read refused shows the open screen, ended, not an error', async () => {
    const w = await appWorld();
    const calls = { n: 0 };
    render(<Shell w={w} onEndedCalls={calls} />);
    await waitFor(() => expect(screen.queryByTestId('btn-approve')).not.toBeNull(), OPT);
    endSessionAtServer(w);
    fireEvent.click(screen.getByRole('tab', { name: P.navTickets }));
    await expectOpenScreenOnly(calls);
  });

  it('the Mandates tab: its read refused shows the open screen, ended, not an error', async () => {
    const w = await appWorld();
    const calls = { n: 0 };
    render(<Shell w={w} onEndedCalls={calls} />);
    await waitFor(() => expect(screen.queryByTestId('btn-approve')).not.toBeNull(), OPT);
    endSessionAtServer(w);
    fireEvent.click(screen.getByRole('tab', { name: P.navMandates }));
    await expectOpenScreenOnly(calls);
  });

  it('the Devices tab: its read refused shows the open screen, ended, not an error', async () => {
    const w = await appWorld();
    const calls = { n: 0 };
    render(<Shell w={w} onEndedCalls={calls} />);
    await waitFor(() => expect(screen.queryByTestId('btn-approve')).not.toBeNull(), OPT);
    endSessionAtServer(w);
    fireEvent.click(screen.getByRole('tab', { name: P.navDevices }));
    await expectOpenScreenOnly(calls);
  });
});

describe('only an ended session ends the session', () => {
  it('a refused check (401 BAD_CHECK) or another session\'s refusal leaves this session open', async () => {
    const w = await appWorld();
    const rt = w.appRt as unknown as { api: import('./lib/as-api').AsApi; session: import('./lib/session').DeviceSession };
    const token = rt.session.bearer()!;
    expect(token).toBeTruthy();
    const call = w.as.call.bind(w.as);
    let answer: { code: string } | null = null;
    w.as.call = async (m, p, o) => (answer ? { status: 401, body: { approved: false, errors: [{ code: answer.code, message: 'x' }] } } : call(m, p, o));
    answer = { code: 'BAD_CHECK' };
    expect((await rt.api.chain('did:key:x', token)).ok).toBe(false);
    expect(rt.session.bearer()).toBe(token);
    answer = { code: 'SESSION_EXPIRED' };
    expect((await rt.api.chain('did:key:x', 'another-token')).ok).toBe(false);
    expect(rt.session.bearer()).toBe(token);
    // A late refusal of an older session's call, reported by a reader: still not this session's end.
    rt.session.lost('an-older-token');
    expect(rt.session.bearer()).toBe(token);
    expect((await rt.api.chain('did:key:x', token)).ok).toBe(false);
    expect(rt.session.bearer()).toBeNull();
  });
});

describe('a decision the server refuses as an ended session (B3 review)', () => {
  it('the phone opens the session again with one touch and sends it again; the card stays and shows the result, never the open screen', async () => {
    const w = await appWorld();
    const calls = { n: 0 };
    render(<Shell w={w} onEndedCalls={calls} />);
    await waitFor(() => expect(screen.queryByTestId('btn-approve')).not.toBeNull(), OPT);
    const as = w.as as unknown as { expireSessionOnDecision: boolean; decisions: unknown[] };
    const check = (w.appRt as unknown as { check: { proved: string[] } }).check;
    const touches = check.proved.length;
    as.expireSessionOnDecision = true;
    // The decision reads the list again (App.tsx handleDecided -> load); applying a read ends with push.settle. The test ends only
    // once every list read from here on was applied, or a read lands on a page already taken down (the late write behind gateway CI
    // 52965461080 in approvals-page.test.tsx; here it was not the file's last test, so it did not crash yet).
    const rtx = w.appRt as unknown as { push: PushControl; reader: { list: (...a: never[]) => unknown } };
    const reads = vi.spyOn(rtx.reader, 'list');
    const settled = vi.spyOn(rtx.push, 'settle');
    // The card is drawn again while its reads land: the tap goes to the button on screen.
    let tapped = false;
    await waitFor(() => { const b = screen.queryByTestId('btn-approve'); if (b && !tapped) { fireEvent.click(b); tapped = true; } expect(tapped).toBe(true); }, OPT);
    await waitFor(() => expect(as.decisions).toHaveLength(1), OPT);
    await waitFor(() => expect(screen.getByTestId('approval-panel').textContent).toMatch(/Approved/), OPT);
    expect(screen.queryByTestId('open-screen')).toBeNull();
    expect(calls.n).toBe(0);
    expect(check.proved.length).toBe(touches + 1);
    expect((w.appRt as unknown as { session: { bearer(): string | null } }).session.bearer()).not.toBeNull();
    await waitFor(() => { expect(reads).toHaveBeenCalled(); expect(settled.mock.calls.length).toBeGreaterThanOrEqual(reads.mock.calls.length); }, OPT);
    await act(async () => { await Promise.all(settled.mock.results.map((x) => x.value)); });
  });
});

describe('the shell\'s watch on the session never pulls a card away while a decision holds it (B3 review)', () => {
  function Watch({ w, ended }: { w: AppWorld; ended: { n: number } }) {
    useSessionWatch(w.appRt as never, () => true, () => { ended.n++; }, 50);
    return null;
  }
  const rtOf = (w: AppWorld) => w.appRt as unknown as { session: import('./lib/session').DeviceSession };

  it('neither the timer nor coming back to the front shows the open screen while the decision holds the session; afterwards they do', async () => {
    const w = await appWorld();
    const ended = { n: 0 };
    render(<Watch w={w} ended={ended} />);
    const session = rtOf(w).session;
    let release: () => void = () => undefined;
    const held = session.hold(() => new Promise<void>((r) => { release = r; }));
    // The server ended the session while the decision runs (it is opening it again with the touch).
    session.lost();
    await act(async () => { await sleep(200); });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await sleep(50); });
    expect(ended.n).toBe(0);
    release();
    await held;
    await act(async () => { await sleep(200); });
    expect(ended.n).toBeGreaterThan(0);
  });
});
