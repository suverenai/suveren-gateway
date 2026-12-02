import { useCallback, useRef, type ReactNode } from 'react';
import { AreaIcon } from '@suveren/approval-card/components/AreaIcon';
import { areaIcon } from '@suveren/approval-card/lib/area';

/**
 * Shared pieces of the mandate, ticket and blocked cards (UI spec §18): the
 * approval card's look (§17) — type line, plain title, grey tile, folded rows
 * that open one at a time. Styles live in the "OBJECT PAGES — UI spec §18"
 * section of design-system.css (`.ob-*`).
 */

export function ObLock() {
  return <svg className="ob-i" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>;
}

export function ObChev() {
  return <svg className="ob-i ob-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>;
}

/**
 * "[icon AREA] [mode] Mandate · Revoked" — the area is the first label (grey, with its icon), then the optional badge, then quiet parts.
 * `tag` is a solid kind label for the cards that still use one.
 */
export function ObTypeLine({ tag, areaTag, parts, className, profileId, badge }: { tag?: string; /** The area's name: the grey first label, with the area's icon. */ areaTag?: string; parts: Array<ReactNode | null | undefined | false>; className?: string; profileId?: string; /** After the first label (a mandate's commitment badge). */ badge?: ReactNode }) {
  return (
    <div className={`ob-type${className ? ` ${className}` : ''}`}>
      {tag && <span className="ob-tag">{tag}</span>}
      {areaTag && <span className="ob-tag ob-tag-area">{profileId && <AreaIcon icon={areaIcon(profileId)} />}{areaTag}</span>}
      {badge}
      {/* On a phone the plain words start their own line after the labels, the same on every card (not only where the badge is wide). */}
      {areaTag && <span className="ob-break" aria-hidden="true" />}
      {parts.filter(Boolean).map((p, i) => <span key={i} className={i === 0 && profileId && !areaTag ? 'ob-area' : undefined}>{i === 0 && profileId && !areaTag && <AreaIcon icon={areaIcon(profileId)} />}{p}</span>)}
    </div>
  );
}

/** A folded row: one line (name + one-line summary), chevron. Opens grey. */
export function ObFold({ title, summary, children, open, testId, attrs, onToggle }: {
  title: string;
  summary?: ReactNode;
  children: ReactNode;
  open?: boolean;
  testId?: string;
  /** Extra attributes on the <details> (e.g. data-ok). */
  attrs?: Record<string, string>;
  onToggle?: (open: boolean) => void;
}) {
  return (
    <details
      className="ob-fold"
      data-testid={testId}
      {...attrs}
      open={open}
      onToggle={onToggle ? (e) => onToggle((e.currentTarget as HTMLDetailsElement).open) : undefined}
    >
      <summary>
        <span className="h">{title}</span>
        {summary != null && <span className="one">{summary}</span>}
        <ObChev />
      </summary>
      <div className="ob-fold-body">{children}</div>
    </details>
  );
}

/**
 * Folded rows inside the element carrying this ref are an accordion (§18.1):
 * opening one closes any other open one in the same card. A callback ref, so
 * it also works for an element that mounts later (an opened card).
 */
export function useFoldAccordion<T extends HTMLElement>() {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((el: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    const onToggle = (e: Event) => {
      const d = e.target as HTMLDetailsElement;
      if (!d.open || !d.classList?.contains('ob-fold')) return;
      el.querySelectorAll<HTMLDetailsElement>('details.ob-fold[open]').forEach((o) => { if (o !== d) o.open = false; });
    };
    el.addEventListener('toggle', onToggle, true);
    cleanup.current = () => el.removeEventListener('toggle', onToggle, true);
  }, []);
}
