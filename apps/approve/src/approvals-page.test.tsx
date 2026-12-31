// @vitest-environment jsdom
/**
 * The shared Approvals page on the phone (app level: the real Home screen, the real reader, test-kit's fake Authority Server):
 * it renders from the server's data, the "Show" menu and the All view's filters work, and what a phone cannot do is left out.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { Home, type HomeTab } from './App';
import { appWorld, type AppWorld } from './lib/app-world';
import { APPROVALS_TEXTS } from './lib/page-host/approvals';
import { P } from './texts';
import { refusal } from './lib/test-kit';

vi.hoisted(() => {
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); }, removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } });
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });
afterEach(() => cleanup());
const OPT = { timeout: 8000 };

function Host({ w }: { w: AppWorld }) {
  const [tab, setTab] = useState<HomeTab>('requests');
  return <Home rt={w.appRt} tab={tab} setTab={setTab} persistent={true} updated={false} onEnded={() => undefined} onRemovedSelf={() => undefined} openRequest={null} onOpened={() => undefined} />;
}
/**
 * The panel opens on the waiting request by itself and reads and checks it; "Later" leaves the list. Later is tapped only once
 * the check is done (its buttons come only after a passed check, as in app-flow.test.tsx): tapped before, the check outlived
 * the test and wrote its result into a page already taken down — after the file's last test, into a test environment
 * already gone ("window is not defined" at App.tsx readCard, gateway CI 52965461080).
 */
const toList = async () => {
  const later = await screen.findByTestId('approval-later', undefined, OPT);
  await screen.findByTestId('btn-change-needed', undefined, OPT);
  fireEvent.click(later);
};
const show = (v: 'me' | 'others' | 'all') => fireEvent.change(screen.getByTestId('queue-view'), { target: { value: v } });
const other = (w: AppWorld, id: string, over: Record<string, unknown> = {}) => ({
  ...(w.as.pending[0] as Record<string, unknown>), id, tool: 'email__send_message', status: 'pending', pendingApprovers: ['someone-else'], approvedBy: {}, createdBy: 'user-me', createdAt: w.as.clock - 3600, ...over,
});

describe('the Approvals page on the phone', () => {
  it('For me: the gateway\'s title, Show menu and count line, with the request from the server', async () => {
    const w = await appWorld();
    render(<Host w={w} />);
    await toList();
    expect(await screen.findByRole('heading', { name: 'Approvals', level: 1 })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByTestId('approval-row').length).toBeGreaterThan(0), OPT);
    await waitFor(() => expect(document.body.textContent).toContain('1 waiting for you'), OPT);
    expect(document.body.textContent).toContain('oldest first');
    expect([...(screen.getByTestId('queue-view') as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['For me', 'Others', 'All']);
  });

  it('Others: what waits on other people, from the server; no Cancel and no Withdraw (a phone decision is signed on a card)', async () => {
    const w = await appWorld();
    w.as.createdByMe.push(other(w, 'prop_other0001'));
    render(<Host w={w} />);
    await toList();
    await screen.findByTestId('queue-view');
    show('others');
    await waitFor(() => expect(document.body.textContent).toContain('send_message'), OPT);
    expect(screen.queryByRole('button', { name: /^(cancel|withdraw)/i })).toBeNull();
    expect(document.body.textContent).not.toContain('Nothing is waiting on others.');
  });

  it('Others, nothing: the gateway\'s empty text', async () => {
    const w = await appWorld();
    render(<Host w={w} />);
    await toList();
    await screen.findByTestId('queue-view');
    show('others');
    await waitFor(() => expect(document.body.textContent).toContain('Nothing is waiting on others.'), OPT);
  });

  it('Others: a failed read says so and never shows the older list as if it were current', async () => {
    const w = await appWorld();
    w.as.createdByMe.push(other(w, 'prop_other0001'));
    render(<Host w={w} />);
    await toList();
    await screen.findByTestId('queue-view');
    show('others');
    await waitFor(() => expect(document.body.textContent).toContain('send_message'), OPT);
    // the next read fails
    const orig = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => (m === 'GET' && p.includes('creator=me') ? refusal(500, 'X') : orig(m, p, o));
    show('me');
    show('others');
    expect((await screen.findByTestId('others-read-failed', undefined, OPT)).textContent).toBe(P.listFailed);
    expect(document.body.textContent).not.toContain('send_message');
    expect(document.body.textContent).not.toContain('Nothing is waiting on others.');
  });

  it('All: a failed read says so and never shows the older list as if it were current', async () => {
    const w = await appWorld();
    w.as.decided.push(other(w, 'prop_done0001', { status: 'executed', profileId: 'sales@0.4', pendingApprovers: [] }));
    render(<Host w={w} />);
    await toList();
    await screen.findByTestId('queue-view');
    show('all');
    fireEvent.click(await screen.findByRole('button', { name: 'All' }, OPT));
    await screen.findByTestId('thread-record-row', undefined, OPT);
    const orig = w.as.call.bind(w.as);
    w.as.call = async (m, p, o) => (m === 'GET' && p.startsWith('/api/proposals?') && p.includes('status=all') ? refusal(500, 'X') : orig(m, p, o));
    show('me');
    show('all');
    expect((await screen.findByTestId('thread-read-failed', undefined, OPT)).textContent).toBe(P.listFailed);
    expect(screen.queryByTestId('thread-record-row')).toBeNull();
  });

  it('All: Pending / All chips and the area chip filter; a decided proposal is a record row that says where the details are', async () => {
    const w = await appWorld();
    w.as.decided.push(other(w, 'prop_done0001', { status: 'executed', profileId: 'sales@0.4', pendingApprovers: [] }));
    render(<Host w={w} />);
    await toList();
    await screen.findByTestId('queue-view');
    show('all');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pending' })).toBeTruthy(), OPT);
    // pending: only the waiting request, no record row
    await waitFor(() => expect(screen.getAllByTestId('approval-row').length).toBeGreaterThan(0), OPT);
    expect(screen.queryByTestId('thread-record-row')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const rec = await screen.findByTestId('thread-record-row', undefined, OPT);
    expect(within(rec).getByText('Executed')).toBeTruthy();
    expect(rec.textContent).toContain(APPROVALS_TEXTS.detailsOnComputer);
    // the area chip filters
    const chips = [...document.querySelectorAll('.filter-chip')].map((c) => c.textContent);
    // 'sales@0.4' is not an area this phone checked: the chip says so instead of a name made from the server's id
    expect(chips).not.toContain('Sales');
    expect(chips).toContain('Other area');
    fireEvent.click(screen.getAllByRole('button', { name: 'Other area' })[0]);
    await waitFor(() => expect(screen.queryAllByTestId('approval-row')).toHaveLength(0), OPT);
    expect(screen.getByTestId('thread-record-row')).toBeTruthy();
    // the phone is never offered tickets: "Automatic actions" shows (page rule) but nothing invented appears
    expect(document.body.textContent).toContain('Automatic actions');
  });
});
