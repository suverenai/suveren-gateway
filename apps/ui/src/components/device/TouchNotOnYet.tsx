import { useState } from 'react';
import { T, DRAFT } from '../../lib/device-texts';
import { deviceClient } from '../../lib/device-client';
import { turnOnTouchUnlock, touchNeedsNotice } from '../../lib/touch-unlock';
import { DeviceScreen, Notice } from './DeviceScreen';

/**
 * DEC-92: set-up tried to turn on Touch ID / Windows Hello and it did not succeed on a computer that has it. The person
 * learns it here, can try once more (one more touch, with the password still in memory) or carry on without it: never
 * blocks. The password is held by the caller only while this screen shows; `onContinue` is where it is dropped.
 */
export function TouchNotOnYet({ password, onContinue }: { password: string; onContinue: () => void }) {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    if (busy) return;
    setBusy(true);
    const outcome = await turnOnTouchUnlock(deviceClient, password);
    if (touchNeedsNotice(outcome)) { setBusy(false); return; }
    onContinue();
  };
  return (
    <DeviceScreen>
      {busy
        ? <Notice kind="info">{DRAFT.touchSetupWaiting}</Notice>
        : <Notice kind="info"><span data-testid="touch-not-on-yet">{DRAFT.touchNotOnYet}{' '}
            <button type="button" className="btn btn-secondary btn-sm" style={{ margin: '0 0.25rem' }} onClick={() => void retry()}>{DRAFT.tryAgain}</button>{' '}
            {DRAFT.touchOnLater}</span></Notice>}
      <button type="button" className="btn btn-primary btn-full btn-lg" onClick={onContinue} disabled={busy}>{T.connectedContinue}</button>
    </DeviceScreen>
  );
}
