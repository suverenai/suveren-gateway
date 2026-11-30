import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { DRAFT } from '../../lib/device-texts';
import { DeviceClient, deviceClient } from '../../lib/device-client';
import { useAuth } from '../../contexts/AuthContext';
import { useCheckModes } from '../../lib/use-check-modes';

export type FlowKind = 'reset' | 'rotate' | 'set';

/** The page of each email-link flow: the same pages the link's callback sends the tab back to (control plane CALLBACK_PAGE). */
export const FLOW_PAGE: Record<FlowKind, string> = {
  reset: '/device-setup',
  rotate: '/device-recovery-code',
  set: '/device-check-key',
};

const FLOW_TEXT: Record<FlowKind, string> = {
  reset: DRAFT.flowWaitingReset,
  rotate: DRAFT.flowWaitingRotate,
  set: DRAFT.flowWaitingSet,
};

/**
 * The notice itself: what is waiting, and a link to its page. `passwordCheck`: this computer's check is (or would be) the password check
 * key, so adding it is not "turning on Touch ID".
 */
export function FlowWaitingNotice({ kind, passwordCheck }: { kind: FlowKind | null; passwordCheck?: boolean }) {
  if (!kind) return null;
  const text = kind === 'set' && passwordCheck ? DRAFT.flowWaitingSetPassword : FLOW_TEXT[kind];
  return (
    <div className="alert alert-info" role="status" data-testid="flow-waiting">
      <span>{text}</span>{' '}
      <Link className="btn btn-primary btn-sm" to={FLOW_PAGE[kind]}>{DRAFT.flowWaitingContinue}</Link>
    </div>
  );
}

/** Which email-link flow is live on this gateway, from its status (nothing secret); null for none. */
export async function liveFlowKind(client: Pick<DeviceClient, 'status'>): Promise<FlowKind | null> {
  const s = await client.status();
  const r = s.ok ? s.data.recovery : undefined;
  return r?.recoveryPending && (r.kind === 'reset' || r.kind === 'rotate' || r.kind === 'set') ? r.kind : null;
}

/**
 * Above every page of the app shell (the dashboard after an unlock included): an email-link flow (recovery, replacing the master code,
 * turning on the check key) that is still live on this gateway, with a link back to it. The person may have opened the emailed link in
 * this tab and unlocked again since (owner walkthrough 2026-11-30); the flow's own page then continues it.
 */
export function FlowWaitingBanner({ client = deviceClient }: { client?: DeviceClient }) {
  const { access, user } = useAuth();
  const active = access === 'password' && Boolean(user);
  const [kind, setKind] = useState<FlowKind | null>(null);
  // Asked only when an add-check flow waits: which words fit this computer.
  const modes = useCheckModes(client, active && kind === 'set');
  useEffect(() => {
    if (!active) { setKind(null); return; }
    let live = true;
    void liveFlowKind(client).then(k => { if (live) setKind(k); }, () => { if (live) setKind(null); });
    return () => { live = false; };
  }, [active, client]);
  if (!active) return null;
  return <FlowWaitingNotice kind={kind} passwordCheck={modes?.newCheckWith === 'password' || modes?.checkWith === 'password'} />;
}
