import { CodeBlock } from '@suveren/approval-card/components/DeviceFrame';
import { DeviceRows } from '@suveren/approval-card/components/DeviceRows';
import { WarnIcon } from '@suveren/approval-card/components/WarnIcon';
import type { DeviceRow } from '../lib/chain-view';
import type { PushState } from '../lib/push';
import { P } from '../texts';
import { Notice, Screen, TouchWait, whenText } from './Frame';
import type { RemoveState } from '../lib/remove-driver';

/** The list of devices, from a chain this phone verified itself: the shared device rows (one implementation with the gateway page). */
export function DeviceList({ rows, nowSeconds, onRemove }: { rows: Array<DeviceRow & { adding?: boolean }>; nowSeconds: number; onRemove?: (keyId: string) => void }) {
  return <DeviceRows rows={rows} nowSeconds={nowSeconds} thisDeviceTag={P.devThisPhone} onRemove={onRemove} removeLabel={P.devRemove} />;
}

export interface DevicesScreenProps {
  rows: DeviceRow[];
  /** 24 digits in 6 groups of 4. */
  identityCode: string | null;
  nowSeconds: number;
  persistent: boolean | null;
  updated: boolean;
  version: string;
  build: string;
  onAddComputer: () => void;
  onRefresh: () => void;
  /** Remove a device (stage D3): every device, this phone included (DEC-85). */
  onRemove?: (keyId: string) => void;
  /** What the other devices did (mockup F1, F3), newest first. */
  notices?: string[];
  /** Replacing the master code is offered until done (DEC-85, mockup D1): the label of the device the code was made on. */
  rotateOffer?: string | null;
  onRotate?: () => void;
  busy?: boolean;
  error?: string;
  /** Notifications on this phone (stage D4); absent while their state is read. */
  push?: PushPanelProps;
}

export interface PushPanelProps {
  state: PushState;
  busy?: boolean;
  error?: string;
  onOn: () => void;
  onOff: () => void;
}

/** Notifications on this phone: the state in one sentence and the one button that changes it. */
export function PushPanel(p: PushPanelProps) {
  const line = { on: P.pushStateOn, off: P.pushStateOff, denied: P.pushStateDenied, unsupported: P.pushStateUnsupported }[p.state];
  return (
    <div data-testid="push-panel" data-state={p.state}>
      <p className="form-hint">{line}</p>
      {p.error && <Notice kind="error">{p.error}</Notice>}
      {p.state === 'off' && <button type="button" className="btn btn-secondary btn-full" onClick={p.onOn} disabled={p.busy}>{P.pushTurnOn}</button>}
      {p.state === 'on' && <button type="button" className="btn btn-ghost btn-full" onClick={p.onOff} disabled={p.busy}>{P.pushTurnOff}</button>}
    </div>
  );
}

export function DevicesScreen(p: DevicesScreenProps) {
  return (
    <div className="device-screen">
      <h1>{P.devicesTitle}</h1>
      {p.updated && <Notice kind="info">{P.appUpdated}</Notice>}
      {p.error && <Notice kind="error">{p.error}</Notice>}
      {(p.notices ?? []).map((n, i) => <div key={i} data-testid="chain-notice"><Notice kind="info">{n}</Notice></div>)}
      <DeviceList rows={p.rows} nowSeconds={p.nowSeconds} onRemove={p.onRemove} />
      {p.identityCode && <CodeBlock label={P.devIdentity} code={p.identityCode} testid="identity-code" />}
      <button type="button" className="btn btn-primary btn-full btn-lg" onClick={p.onAddComputer} disabled={p.busy}>{P.devAddComputer}</button>
      <button type="button" className="btn btn-ghost btn-full" onClick={p.onRefresh} disabled={p.busy}>{P.devRefresh}</button>
      {/* DEC-96: replacing the master code is a plain section here, not an offer after joining. */}
      {p.onRotate && (
        <div data-testid="rotate-section">
          <h2 style={{ fontSize: 'var(--text-lead)' }}>{P.rotateTitle}</h2>
          <p>{P.rotateWhy}</p>
          <p>{P.rotateNeedPaper}</p>
          <button type="button" className="btn btn-secondary btn-full" onClick={p.onRotate} disabled={p.busy}>{P.rotateStart}</button>
        </div>
      )}
      {p.push && <PushPanel {...p.push} />}
      <p className="form-hint" data-testid="second-icon">{P.secondIcon}</p>
      {p.persistent !== null && <p className="form-hint">{p.persistent ? P.storagePersistent : P.storageNotPersistent}</p>}
      <p className="form-hint" data-testid="app-version">{P.appVersion(p.version, p.build)}</p>
    </div>
  );
}

export interface RemoveScreenProps {
  state: RemoveState;
  nowSeconds: number;
  onConfirm: () => void;
  onCancel: () => void;
  /** Cancel while the touch is asked or after it failed: back to the confirm screen. */
  onCancelTouch: () => void;
  onAdd: () => void;
  onDone: () => void;
}

/** Remove a device (mockup C2–C4): what it does, the list after the change, then the touch. */
export function RemoveScreen({ state: st, nowSeconds, onConfirm, onCancel, onCancelTouch, onAdd, onDone }: RemoveScreenProps) {
  switch (st.step) {
    case 'idle':
      return null;
    case 'confirm':
    case 'checking':
    case 'sending': {
      const t = st.target;
      return (
        <Screen title={st.self ? P.removeSelfTitle : P.removeTitle(t.label)}>
          {/* UI review (DEC-88): the device being removed at the top, what removing does in a warning box, the list after the
              change, then the safe option above the destructive one, which names what it removes. */}
          <div className="su-top" data-testid="removing">
            <DeviceList rows={[t]} nowSeconds={nowSeconds} />
          </div>
          <div className="warn-box" data-testid="remove-warning">
            <WarnIcon />
            <div>
              {st.self ? <p>{P.removeSelfEffect}</p> : (
                <>
                  <p>{t.kind === 'gateway' ? P.removeComputerEffect(t.label) : P.removePhoneEffect(t.label)}</p>
                  {t.kind === 'gateway' && <p>{P.removeLogins(t.label)}</p>}
                </>
              )}
              {st.step === 'confirm' && t.canGrant && st.mandates !== 0 && <p data-testid="remove-mandates"><strong>{P.removeMandates(st.mandates, st.self)}</strong></p>}
              {st.step === 'confirm' && st.signedTeam && <p data-testid="remove-signed-team">{P.removeSignedTeam(t.label)}</p>}
              {st.step === 'confirm' && st.lastButOne && <p data-testid="remove-last-but-one">{P.removeLastButOne}</p>}
            </div>
          </div>
          {st.step === 'confirm' && (
            <>
              <p>{P.removeListAfter}</p>
              <DeviceList rows={st.after} nowSeconds={nowSeconds} />
              <div className="btns-stack">
                <button type="button" className="btn btn-secondary" onClick={onCancel} data-testid="remove-cancel">{P.cancel}</button>
                <button type="button" className="btn btn-outline-strong btn-lg" onClick={onConfirm} data-testid="remove-confirm">{(st.lastButOne ? P.removeAnyway : P.removeButtonNamed)(t.label, st.self)}</button>
              </div>
            </>
          )}
          {st.step === 'checking' && (
            <TouchWait text={P.touchWait} error={st.error} onRetry={onConfirm} onCancel={onCancelTouch} retryLabel={P.tryAgain} cancelLabel={P.cancel} />
          )}
          {/* The touch was given: the request may be on its way. No Cancel. */}
          {st.step === 'sending' && <TouchWait text={P.doSend} />}
        </Screen>
      );
    }
    case 'refused':
      return (
        <Screen title={st.self ? P.removeSelfTitle : P.removeTitle(st.target.label)}>
          <div data-testid="remove-refused"><Notice kind="error">{st.error}</Notice></div>
          <button type="button" className="btn btn-primary btn-full" onClick={onAdd}>{P.devAddComputer}</button>
          <button type="button" className="btn btn-ghost btn-full" onClick={onCancel}>{P.cancel}</button>
        </Screen>
      );
    case 'done':
      return (
        <Screen title={P.devicesTitle}>
          <Notice kind="success">{P.removeDone(st.label)}</Notice>
          {st.listError && <div data-testid="list-not-refreshed"><Notice kind="info">{st.listError}</Notice></div>}
          <p>{P.removeListNow}</p>
          <DeviceList rows={st.rows} nowSeconds={nowSeconds} />
          <button type="button" className="btn btn-primary btn-full" onClick={onDone}>{P.continue}</button>
        </Screen>
      );
    case 'failed':
      return (
        <Screen title={st.target ? P.removeTitle(st.target.label) : P.devicesTitle}>
          <Notice kind="error">{st.error}</Notice>
          <button type="button" className="btn btn-primary btn-full" onClick={onDone}>{P.back}</button>
        </Screen>
      );
  }
}
