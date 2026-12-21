import { useEffect, useState } from 'react';
import { T, DRAFT, touchScreenReason } from '../../lib/device-texts';
import { deviceClient } from '../../lib/device-client';
import { turnOnTouchUnlock, touchNeedsNotice, retryCanWork } from '../../lib/touch-unlock';
import { DeviceScreen, Notice } from './DeviceScreen';

export interface TouchReason { code?: string; retryAfterSeconds?: number }

/**
 * DEC-92: set-up tried to turn on Touch ID / Windows Hello and it did not succeed on a computer that has it. The person
 * learns it here, with the reason (the same words Settings uses), can try once more (one more touch, with the password
 * still in memory) or carry on without it: never blocks. Try again is offered only where another try can work. The
 * password is held by the caller only while this screen shows; `onContinue` is where it is dropped.
 */
export function TouchNotOnYet({ password, reason: first, onContinue }: { password: string; reason?: TouchReason; onContinue: () => void }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<TouchReason | undefined>(first);
  // Too many tries names a wait: when it has passed, another try can work again.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    setWaited(false);
    if (reason?.code !== 'too_many_attempts' || !reason.retryAfterSeconds) return;
    const id = window.setTimeout(() => setWaited(true), reason.retryAfterSeconds * 1000);
    return () => window.clearTimeout(id);
  }, [reason]);
  const canRetry = retryCanWork(reason?.code) || waited;
  const retry = async () => {
    if (busy) return;
    setBusy(true);
    const r = await turnOnTouchUnlock(deviceClient, password, { retry: true });
    if (touchNeedsNotice(r)) { setReason({ code: r.code, retryAfterSeconds: r.retryAfterSeconds }); setBusy(false); return; }
    onContinue();
  };
  return (
    <DeviceScreen>
      {busy
        ? <Notice kind="info">{DRAFT.touchSetupWaiting}</Notice>
        : <>
            <Notice kind="info"><span data-testid="touch-not-on-yet">
              {canRetry
                ? <>{DRAFT.touchNotOnYet}{' '}<button type="button" className="btn btn-secondary btn-sm" style={{ margin: '0 0.25rem' }} onClick={() => void retry()}>{DRAFT.tryAgain}</button>{' '}{DRAFT.touchOnLater}</>
                : DRAFT.touchNotOnYetLater}
            </span></Notice>
            {reason?.code && !waited && <Notice kind="error">{touchScreenReason(reason.code, reason.retryAfterSeconds)}</Notice>}
          </>}
      <button type="button" className="btn btn-primary btn-full btn-lg" onClick={onContinue} disabled={busy}>{T.connectedContinue}</button>
    </DeviceScreen>
  );
}
