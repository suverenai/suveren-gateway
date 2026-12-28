import { useEffect, useState } from 'react';

/**
 * B1 (gate G5): above every page while the gateway cannot confirm that its Authority Server speaks a protocol version it speaks.
 * Until then the gateway refuses every change that hands out authority (giving or changing a mandate, approving, team list changes,
 * pairing a phone); ending a mandate and rejecting still work.
 *
 * Backend truth: driven only by `/health`'s `asVersions.state` (the control plane's own check, retried there). Nothing while
 * `checking` (the first answer normally comes within a second of the start) or `compatible`, and nothing from a gateway that does
 * not report it.
 */
export const AS_VERSIONS_BANNER = {
  // DRAFT (B1)
  unreachable: 'The gateway cannot yet confirm that its Authority Server fits this gateway. Until it can, nothing can be given, approved or changed here. Ending a mandate and rejecting still work. It keeps checking by itself.',
  // DRAFT (B1)
  incompatible: 'This gateway and its Authority Server do not fit together: they speak different protocol versions. Nothing can be given, approved or changed until one of them is updated. The gateway checks again every 10 minutes. Ending a mandate and rejecting still work.',
} as const;

type State = 'checking' | 'compatible' | 'incompatible' | 'unreachable';

export function useAsVersionsState(): State | null {
  const [state, setState] = useState<State | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      fetch('/health')
        .then((r) => r.json())
        .then((d: { asVersions?: { state?: unknown } }) => {
          const s = d.asVersions?.state;
          const next = s === 'checking' || s === 'compatible' || s === 'incompatible' || s === 'unreachable' ? s : null;
          if (cancelled) return;
          setState(next);
          // While the gateway still waits for an answer, look again soon, so the banner goes the moment the answer is in.
          timer = setTimeout(check, next === 'checking' || next === 'unreachable' ? 5_000 : 30_000);
        })
        .catch(() => { if (!cancelled) timer = setTimeout(check, 30_000); });
    };
    check();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, []);
  return state;
}

export function AsVersionsBanner() {
  const state = useAsVersionsState();
  if (state !== 'unreachable' && state !== 'incompatible') return null;
  return (
    <div className="alert alert-error as-versions-banner" role="alert">
      <span>{AS_VERSIONS_BANNER[state]}</span>
    </div>
  );
}
