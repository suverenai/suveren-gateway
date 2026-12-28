// @vitest-environment jsdom
/**
 * A colleague approves an above-cap action on the panel (release 0.58.0 walk, finding 5). The gateway tells the page about the decision
 * ('proposal-approved', sent before the decision's own answer) and the queue is read again: the approval is no longer "for me" and
 * leaves the queue while the card still waits for its answer. The panel then took the card out of the page; when the answer came, a
 * NEW card for the old approval was put up, read the proposal as decided ("This request was already decided, or it ran out."), and
 * held the panel: no stamp, no next card until a reload.
 * The card a decision is out on must stay the same element until the gateway answered, then show its result and move on.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useEffect } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type CardProps = {
  entry: { id: string };
  onDecided: (id: string, kind: 'approve', result: Record<string, never>) => void;
  onBusyChange?: (busy: boolean) => void;
  onOutcome?: (id: string, outcome: 'done') => void;
};
const cards = vi.hoisted(() => ({ mounts: {} as Record<string, number>, props: {} as Record<string, CardProps> }));
const queue = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../contexts/ApprovalQueueContext', () => ({ useApprovalQueue: () => queue.value }));
vi.mock('./QueueCard', () => ({
  QueueCard: (p: CardProps) => {
    cards.props[p.entry.id] = p;
    useEffect(() => { cards.mounts[p.entry.id] = (cards.mounts[p.entry.id] ?? 0) + 1; }, [p.entry.id]);
    return <div data-testid="approval-card" data-proposal-id={p.entry.id} />;
  },
}));
vi.mock('@suveren/approval-card/components/ApprovalPanelHead', () => ({
  ApprovalPanelHead: (p: { onLater: () => void; position: { index: number; total: number } | null }) => (
    <div><span data-testid="pos">{p.position ? `${p.position.index} of ${p.position.total}` : ''}</span><button type="button" data-testid="later" onClick={p.onLater}>Later</button></div>
  ),
}));

import { ApprovalPanelHost } from './ApprovalPanelHost';

const entry = (id: string, createdAt: number) => ({ id, route: 'approver', proposal: { id, tool: 'erp__create_invoice', createdAt } });
function queueOf(entries: ReturnType<typeof entry>[]) {
  return {
    entries, ids: entries.map((e) => e.id), loaded: true, settingRead: true, autoOpen: true, userId: 'ben',
    markDecided: () => undefined, refresh: async () => undefined, openRequest: null, requestOpen: () => undefined, setAutoOpen: async () => undefined,
  };
}
const ui = () => <MemoryRouter initialEntries={['/']}><ApprovalPanelHost /></MemoryRouter>;
const shownId = () => screen.getByTestId('approval-card').getAttribute('data-proposal-id');
const panelOpen = () => screen.getByTestId('approval-panel').classList.contains('is-open');
const stubMedia = () => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
};

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the panel while a decision is out', () => {
  it('keeps the same card when the queue drops its approval before the answer, then shows the result and opens the next', () => {
    vi.useFakeTimers();
    cards.mounts = {}; cards.props = {};
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
    queue.value = queueOf([entry('inv', 1), entry('next', 2)]);
    const { rerender } = render(ui());
    expect(shownId()).toBe('inv');

    // Approve pressed: the card reports a decision out.
    act(() => cards.props.inv.onBusyChange?.(true));
    // The server's event about this very decision arrives first: the re-read queue no longer has it.
    queue.value = queueOf([entry('next', 2)]);
    rerender(ui());
    expect(shownId()).toBe('inv');
    expect(cards.mounts.inv).toBe(1);
    // The count still counts the card on screen.
    expect(screen.getByTestId('pos').textContent).toBe('1 of 2');

    // The gateway answers: the same card shows its result, the panel holds it, then opens the next one.
    act(() => cards.props.inv.onDecided('inv', 'approve', {}));
    expect(shownId()).toBe('inv');
    expect(cards.mounts.inv).toBe(1);
    act(() => cards.props.inv.onOutcome?.('inv', 'done'));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shownId()).toBe('next');
    expect(cards.mounts.inv).toBe(1);
  });

  it('sent away (Later) while the decision is out: the card stays the same element out of sight; reopened, it is that card', () => {
    vi.useFakeTimers();
    cards.mounts = {}; cards.props = {};
    stubMedia();
    queue.value = queueOf([entry('inv', 1), entry('next', 2)]);
    const { rerender } = render(ui());
    act(() => cards.props.inv.onBusyChange?.(true));
    fireEvent.click(screen.getByTestId('later'));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(panelOpen()).toBe(false);
    // Out of sight but still the card the decision is out on.
    expect(shownId()).toBe('inv');
    expect(cards.mounts.inv).toBe(1);
    // Opened again from the strip before the answer: the same card, not a new one.
    fireEvent.click(screen.getByTestId('approval-strip-open'));
    expect(panelOpen()).toBe(true);
    queue.value = queueOf([entry('next', 2)]);
    rerender(ui());
    expect(shownId()).toBe('inv');
    expect(cards.mounts.inv).toBe(1);
    act(() => cards.props.inv.onDecided('inv', 'approve', {}));
    act(() => cards.props.inv.onOutcome?.('inv', 'done'));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shownId()).toBe('next');
    expect(cards.mounts.inv).toBe(1);
  });

  it('sent away and the answer arrives out of sight: no result comes back over the next approval, and no new card for the decided one', () => {
    vi.useFakeTimers();
    cards.mounts = {}; cards.props = {};
    stubMedia();
    queue.value = queueOf([entry('inv', 1), entry('next', 2)]);
    const { rerender } = render(ui());
    act(() => cards.props.inv.onBusyChange?.(true));
    fireEvent.click(screen.getByTestId('later'));
    act(() => { vi.advanceTimersByTime(1000); });
    queue.value = queueOf([entry('next', 2)]);
    rerender(ui());
    act(() => cards.props.inv.onDecided('inv', 'approve', {}));
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.click(screen.getByTestId('approval-strip-open'));
    expect(shownId()).toBe('next');
    expect(cards.mounts.inv).toBe(1);
  });

  it('a card that becomes busy only with its answer (a lost answer the server held) is not held after it settled', () => {
    vi.useFakeTimers();
    cards.mounts = {}; cards.props = {};
    stubMedia();
    queue.value = queueOf([entry('inv', 1), entry('next', 2)]);
    render(ui());
    // The poll finds the server holds this card's decision: onDecided first, then the busy effect fires (idle -> done).
    act(() => cards.props.inv.onDecided('inv', 'approve', {}));
    act(() => cards.props.inv.onBusyChange?.(true));
    act(() => cards.props.inv.onOutcome?.('inv', 'done'));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(shownId()).toBe('next');
  });
});
