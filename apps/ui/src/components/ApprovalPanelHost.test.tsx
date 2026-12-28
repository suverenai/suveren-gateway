// @vitest-environment jsdom
/**
 * The approval panel opens by itself on a page (here the Dashboard). Going to the Approvals page used to close it at once: the
 * card the person was looking at — with an unlock password half typed in it — slid away and was taken out of the page, while the
 * same approval stood in the list below. (e2e team-approval-leaving: Ben's first Approve click; trace: the panel had `is-open` on
 * "/", the page pushed "/approvals", the panel lost `is-open`, the card went "not visible", then "detached".)
 * The card must stay the same element, with what was typed, as long as its approval waits.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { useEffect, useRef } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const queue = vi.hoisted(() => ({
  value: null as unknown,
}));
vi.mock('../contexts/ApprovalQueueContext', () => ({ useApprovalQueue: () => queue.value }));
vi.mock('./QueueCard', () => ({
  // A card that keeps what the person typed in its own element: a remount would lose it.
  QueueCard: ({ entry }: { entry: { id: string } }) => {
    const mounts = useRef(0);
    useEffect(() => { mounts.current += 1; (window as unknown as { __cardMounts: number }).__cardMounts = ((window as unknown as { __cardMounts?: number }).__cardMounts ?? 0) + 1; }, []);
    return <div data-testid="approval-card" data-proposal-id={entry.id}><input type="password" data-testid="pw" /></div>;
  },
}));
vi.mock('@suveren/approval-card/components/ApprovalPanelHead', () => ({ ApprovalPanelHead: () => <div /> }));

import { ApprovalPanelHost } from './ApprovalPanelHost';

let go: (to: string) => void = () => undefined;
function Nav() { const n = useNavigate(); go = (to) => n(to); return null; }

function setup() {
  const entry = { id: 'a', route: 'approver', proposal: { id: 'a', tool: 'payments__create_record', createdAt: 1 } };
  queue.value = {
    entries: [entry], ids: ['a'], loaded: true, settingRead: true, autoOpen: true, userId: 'u',
    markDecided: () => undefined, refresh: async () => undefined, openRequest: null, requestOpen: () => undefined, setAutoOpen: async () => undefined,
  };
  (window as unknown as { __cardMounts?: number }).__cardMounts = 0;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
  render(<MemoryRouter initialEntries={['/']}><Nav /><ApprovalPanelHost /></MemoryRouter>);
}
const panel = () => screen.getByTestId('approval-panel');

afterEach(cleanup);

describe('the open approval panel when the person goes to another page', () => {
  it('stays open, with the same card and what was typed, when the page is Approvals', () => {
    setup();
    expect(panel().getAttribute('aria-hidden')).toBe('false');
    const card = screen.getByTestId('approval-card');
    fireEvent.change(screen.getByTestId('pw'), { target: { value: 'half typed' } });
    act(() => go('/approvals'));
    expect(panel().getAttribute('aria-hidden')).toBe('false');
    expect(screen.getByTestId('approval-card')).toBe(card);
    expect((screen.getByTestId('pw') as HTMLInputElement).value).toBe('half typed');
    expect((window as unknown as { __cardMounts: number }).__cardMounts).toBe(1);
  });

  it('still goes away (into the strip) on any other page', () => {
    setup();
    expect(panel().getAttribute('aria-hidden')).toBe('false');
    act(() => go('/mandates'));
    expect(panel().getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByTestId('approval-strip')).toBeTruthy();
  });
});
