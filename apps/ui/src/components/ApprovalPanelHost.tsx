/**
 * The approval panel that opens by itself.
 *
 * When an approval FOR THIS PERSON is waiting ("For me"), a panel slides in from
 * the right and covers the page except the icon rail. It holds the real approval
 * card — only what is bound plus the gateway's own local data, never text the AI
 * wrote for the approver. "Later" sends it to a narrow strip at the right edge;
 * "Don't open automatically" turns the sliding in off (a gateway setting).
 *
 * The rules (what opens, when, what is on screen) are pure and tested in
 * lib/approval-panel.ts; this component renders them. Everything shown is read
 * from the gateway: the queue and the setting come from ApprovalQueueContext.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useApprovalQueue } from '../contexts/ApprovalQueueContext';
import { useFormInProgress } from '../hooks/useFormInProgress';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { QueueCard } from './QueueCard';
import { ApprovalPanelHead } from '@suveren/approval-card/components/ApprovalPanelHead';
import { announceApprovalDecided, APPROVAL_GONE_EVENT, DECIDED_ELSEWHERE, DECIDED_ELSEWHERE_MS, type DecisionKind, type DecisionResult } from '@suveren/approval-card/lib/approval-flow';
import type { QueueEntry } from '../lib/approval-queue';
import { resultDismissLabel, type ApprovalOutcome } from '@suveren/approval-card/lib/approval-outcome';
import {
  INITIAL_PANEL, RESULT_SHOW_MS, SLIDE_MS, afterDecision, neighbour, panelAfterNavigation, panelChrome, positionOf,
  reconcilePanel, resolveCurrent, stripAutoLabel, type PanelState,
} from '../lib/approval-panel';

/** The queue with a held approval put back at its place (the queue may have dropped it while its decision was out). */
function withHeld(ids: readonly string[], id: string, before: readonly string[]): string[] {
  if (ids.includes(id)) return [...ids];
  const at = before.indexOf(id);
  const out = [...ids];
  out.splice(at < 0 ? 0 : Math.min(at, out.length), 0, id);
  return out;
}

export function ApprovalPanelHost() {
  const q = useApprovalQueue();
  const { pathname } = useLocation();
  const onApprovalsPage = pathname === '/approvals';
  const typing = useFormInProgress(pathname);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  const [panel, setPanel] = useState<PanelState>(INITIAL_PANEL);
  const [currentId, setCurrentId] = useState<string | null>(null);
  // A decision the gateway answered: its card stays (with its result) until the next one opens.
  // `stay`: a refused or unconfirmed approval. The card waits for the person, it never times away.
  const [settling, setSettling] = useState<{ entry: QueueEntry; before: string[]; stay: boolean } | null>(null);
  const settlingRef = useRef<{ id: string; before: string[] } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const compact = useMediaQuery('(max-width: 1099px)');
  // The slide-out takes SLIDE_MS; the content stays mounted until it is gone.
  const [mounted, setMounted] = useState(false);

  const idsRef = useRef<string[]>(q.ids);
  idsRef.current = q.ids;
  const timers = useRef<number[]>([]);
  useEffect(() => () => { timers.current.forEach((t) => window.clearTimeout(t)); }, []);
  const later = useCallback((fn: () => void, ms: number) => { timers.current.push(window.setTimeout(fn, ms)); }, []);

  // The card a decision is out on (Approve pressed, the touch or the answer awaited). It stays the same element until the gateway
  // answered: the gateway announces the decision before its answer reaches the card, and the queue read that follows can drop the
  // approval first. A new card for it would read it as decided elsewhere and hold the panel (release 0.58.0 walk, finding 5).
  // `before`: the queue when the decision went out, so the count and what comes next stay right once the queue has dropped it.
  // Sent away (Later, another page) while it is out, the card stays mounted out of sight, so a reopened panel shows this same card.
  const [busy, setBusy] = useState(false);
  const shownRef = useRef<QueueEntry | null>(null);
  const [out, setOut] = useState<{ entry: QueueEntry; before: string[] } | null>(null);
  const outRef = useRef<{ entry: QueueEntry; before: string[] } | null>(null);
  outRef.current = out;
  const onBusyChange = useCallback((b: boolean) => {
    setBusy(b);
    const e = shownRef.current;
    // A card whose answer is already in (it settles now) is not a decision out: a card that became busy only by its answer (a lost
    // answer the server turned out to hold) would otherwise be held after it settled, and keep the panel on it (review 2026-12-28).
    setOut(b && e && settlingRef.current?.id !== e.id ? { entry: e, before: idsRef.current } : null);
  }, []);
  const pinned = settling || !out ? null : (q.entries.find((e) => e.id === out.entry.id) ?? out.entry);

  // ── What opens, when (pure rules) ──
  const hold = settling !== null || pinned !== null;
  const idsKey = q.ids.join('\u0001');
  useEffect(() => {
    setPanel((prev) => reconcilePanel(prev, {
      ids: idsRef.current,
      loaded: q.loaded && q.settingRead,
      autoOpen: q.autoOpen,
      typing,
      onApprovalsPage,
      hold,
    }));
  }, [idsKey, q.loaded, q.settingRead, q.autoOpen, typing, onApprovalsPage, hold]);

  // The person clicked an approval (a row on the Approvals page, or a dashboard row): the panel opens on it.
  const reqSeq = q.openRequest?.seq ?? 0;
  useEffect(() => {
    if (!q.openRequest) return;
    setCurrentId(q.openRequest.id);
    setPanel((p) => ({ ...p, open: true, owed: false }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqSeq]);

  // Going somewhere else through the icon rail sends the panel away (the approval stays in the strip) — except to the
  // Approvals page, where the card in front of the person stays (it had closed under a password being typed, 2026-12-23).
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current !== pathname) {
      lastPath.current = pathname;
      setPanel((p) => panelAfterNavigation(p, { onApprovalsPage }));
    }
  }, [pathname, onApprovalsPage]);

  const chrome = panelChrome({ count: q.ids.length, open: panel.open, typing, onApprovalsPage, hold });
  const showId = resolveCurrent(q.ids, currentId);
  const shown: QueueEntry | null = settling?.entry ?? pinned ?? q.entries.find((e) => e.id === showId) ?? null;
  shownRef.current = shown;
  // Whether the panel is on screen when a decision's answer arrives (read by that answer, which comes later).
  const onScreenRef = useRef(false);
  onScreenRef.current = chrome.panel;

  // Keep the content while sliding out.
  useEffect(() => {
    if (chrome.panel) { setMounted(true); return; }
    const t = window.setTimeout(() => setMounted(false), SLIDE_MS + 60);
    return () => window.clearTimeout(t);
  }, [chrome.panel]);

  // The rail while the panel is open; the strip's room at the edge.
  useEffect(() => {
    // Animate the sidebar's collapse/expand together with the slide (not for hover, which is quicker).
    document.body.classList.add('apr-has-anim');
    const done = window.setTimeout(() => document.body.classList.remove('apr-has-anim'), SLIDE_MS + 80);
    document.body.classList.toggle('apr-has-rail', chrome.panel);
    document.body.classList.toggle('apr-has-strip', chrome.strip);
    document.body.classList.toggle('apr-has-bar', chrome.bar);
    return () => { window.clearTimeout(done); };
  }, [chrome.panel, chrome.strip, chrome.bar]);
  useEffect(() => () => { document.body.classList.remove('apr-has-rail', 'apr-has-strip', 'apr-has-bar', 'apr-has-anim'); }, []);

  // ── Focus: into the panel when it opens (never when the person is typing — it does not open then), back when it goes ──
  const panelRef = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (chrome.panel && !wasOpen.current) {
      const active = document.activeElement as HTMLElement | null;
      returnFocus.current = active && active !== document.body && !active.closest('[data-apr-ui]') ? active : null;
      const t = window.setTimeout(() => panelRef.current?.querySelector<HTMLElement>('[data-apr-focus]')?.focus({ preventScroll: true }), 30);
      wasOpen.current = true;
      return () => window.clearTimeout(t);
    }
    if (!chrome.panel && wasOpen.current) {
      wasOpen.current = false;
      const back = returnFocus.current;
      returnFocus.current = null;
      if (back && back.isConnected && panelRef.current?.contains(document.activeElement)) back.focus({ preventScroll: true });
    }
    return undefined;
  }, [chrome.panel]);

  // ── Actions ──
  const goLater = useCallback(() => {
    setMenuOpen(false);
    setPanel((p) => ({ ...p, open: false }));
    // A result the person sent away is done with: it must not reappear when the next approval opens the panel.
    if (settlingRef.current) { settlingRef.current = null; setSettling(null); }
  }, []);
  const openPanel = useCallback(() => { setMenuOpen(false); setPanel((p) => ({ ...p, open: true, owed: false })); }, []);

  // Esc = Later.
  useEffect(() => {
    if (!chrome.panel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      goLater();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [chrome.panel, goLater]);

  // The card's result has been on screen long enough, or the person pressed Next / Close: move on.
  const finishSettling = useCallback((id: string) => {
    const s = settlingRef.current;
    if (!s || s.id !== id) return;
    settlingRef.current = null;
    const { next } = afterDecision(s.before, id);
    if (next) {
      setCurrentId(next);
      setSettling(null);
    } else {
      // Nothing left: slide out completely, keep the result on screen until it is gone.
      setPanel((p) => ({ ...p, open: false }));
      later(() => setSettling(null), reducedMotion ? 0 : SLIDE_MS + 80);
    }
  }, [later, reducedMotion]);

  const handleDecided = useCallback((id: string, _kind: DecisionKind, _result: DecisionResult) => {
    const held = outRef.current?.entry.id === id ? outRef.current : null;
    // The queue may already have dropped it (see `out` above): the card that decided is the one held, at its place in the queue.
    const before = held && !idsRef.current.includes(id) ? withHeld(idsRef.current, id, held.before) : idsRef.current;
    const entry = q.entries.find((e) => e.id === id) ?? held?.entry;
    setOut(null);
    if (!entry) return;
    q.markDecided(id);
    // Sent away while the decision was out: the person is done with this card, its result does not come back over the next one.
    if (!onScreenRef.current) {
      void q.refresh();
      announceApprovalDecided();
      return;
    }
    settlingRef.current = { id, before };
    setSettling({ entry, before, stay: false });
    void q.refresh();
    announceApprovalDecided();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.entries, q.markDecided, q.refresh]);

  const handleOutcome = useCallback((id: string, outcome: ApprovalOutcome) => {
    if (settlingRef.current?.id !== id) return;
    if (outcome === 'done') {
      later(() => finishSettling(id), RESULT_SHOW_MS);
    } else if (outcome === 'refused' || outcome === 'unknown') {
      setSettling((s) => (s && s.entry.id === id ? { ...s, stay: true } : s));
    }
  }, [later, finishSettling]);

  // A card found its proposal no longer waiting (decided on another device): it leaves the queue at once and the page says why,
  // for long enough to be read — the notice outlives the card.
  // A count, not a flag: a second card gone within the 8 s keeps the notice up for its own full 8 s.
  const [goneCount, setGoneCount] = useState(0);
  const gone = goneCount > 0;
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (!id || settlingRef.current?.id === id) return;
      q.markDecided(id);
      void q.refresh();
      setGoneCount((n) => n + 1);
      later(() => setGoneCount((n) => Math.max(0, n - 1)), DECIDED_ELSEWHERE_MS);
    };
    window.addEventListener(APPROVAL_GONE_EVENT, on);
    return () => window.removeEventListener(APPROVAL_GONE_EVENT, on);
  }, [q.markDecided, q.refresh, later]); // eslint-disable-line react-hooks/exhaustive-deps

  const noAuto = useCallback(() => { goLater(); void q.setAutoOpen(false); }, [goLater, q]);

  // What opens after a decided card: named on its result while it waits (UI review, DEC-88).
  const nextEntryOf = (before: string[], id: string) => {
    const n = afterDecision(before, id).next;
    return n ? q.entries.find((e) => e.id === n)?.proposal ?? null : null;
  };
  const listForCount = settling ? settling.before : pinned && out ? withHeld(q.ids, pinned.id, out.before) : q.ids;
  const pos = positionOf(listForCount, settling ? settling.entry.id : pinned ? pinned.id : showId);
  const total = listForCount.length;
  const prevId = settling || busy ? null : neighbour(q.ids, showId, -1);
  const nextId = settling || busy ? null : neighbour(q.ids, showId, 1);
  const count = q.ids.length;

  return (
    <>
      {/* "1 approval waiting — Open": while the person is in a form. Nothing slides over it. */}
      {chrome.bar && (
        <div className="apr-bar" role="status" data-apr-ui data-testid="approval-bar">
          <b>{count} {count === 1 ? 'approval' : 'approvals'} waiting</b>
          <span aria-hidden="true">&mdash;</span>
          <button type="button" onClick={openPanel} data-testid="approval-bar-open">Open</button>
        </div>
      )}

      {gone && <div className="apr-notice" role="status" data-apr-ui data-testid="approval-gone-notice">{DECIDED_ELSEWHERE}</div>}

      {/* The panel: always in the page, moved by CSS only so the slide is never cut short. */}
      <aside
        ref={panelRef}
        className={`apr-panel${chrome.panel ? ' is-open' : ''}`}
        aria-label="Approval waiting for you"
        aria-hidden={!chrome.panel}
        data-apr-ui
        data-testid="approval-panel"
      >
        {(mounted || chrome.panel || pinned !== null) && (
          <>
            <ApprovalPanelHead
              compact={compact}
              position={pos}
              total={total}
              prevId={prevId}
              nextId={nextId}
              onMove={setCurrentId}
              onLater={goLater}
              autoOpen={q.autoOpen}
              onToggleAuto={() => { if (q.autoOpen) noAuto(); else void q.setAutoOpen(true); }}
            />
            <div className="apr-body">
              {shown && (
                <div className="apr-stage" key={shown.id} data-proposal-id={shown.id}>
                  <QueueCard
                    entry={shown}
                    onDecided={handleDecided}
                    onBusyChange={onBusyChange}
                    onOutcome={handleOutcome}
                    nextProposal={settling && settling.entry.id === shown.id ? nextEntryOf(settling.before, shown.id) : null}
                    {...(settling?.stay && settling.entry.id === shown.id ? {
                      dismissLabel: resultDismissLabel(afterDecision(settling.before, shown.id).next !== null),
                      onDismissResult: () => finishSettling(shown.id),
                    } : {})}
                  />
                </div>
              )}
            </div>
          </>
        )}
      </aside>

      {/* The strip: where the panel goes when sent away. It also shows when new approvals do not open by themselves. */}
      {chrome.strip && (
        <div className="apr-strip" data-apr-ui data-testid="approval-strip">
          <button type="button" className="apr-strip-open" aria-label={`Open approvals, ${count} waiting`} onClick={openPanel} data-testid="approval-strip-open">
            <span className="apr-n">{count}</span>
            <span className="apr-strip-l">Approvals</span>
          </button>
          <span className="apr-sp" />
          {stripAutoLabel(q.autoOpen) && <span className="apr-strip-auto" data-testid="approval-strip-auto">{stripAutoLabel(q.autoOpen)}</span>}
          <button type="button" className="apr-menu-b" aria-label="Approvals menu" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)} data-testid="approval-strip-menu">&#8942;</button>
          {menuOpen && (
            <div className="apr-pop" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => { setMenuOpen(false); void q.setAutoOpen(q.autoOpen !== true); }}
                data-testid="approval-strip-toggle"
              >
                {q.autoOpen === true ? 'Don’t open automatically' : 'Open automatically again'}
              </button>
              {q.autoOpenError && <p className="apr-err" role="alert">{q.autoOpenError}</p>}
            </div>
          )}
        </div>
      )}
    </>
  );
}
