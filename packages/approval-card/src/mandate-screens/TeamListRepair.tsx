/**
 * "Check your member list and sign it again": the admin's computer cannot check the team's signed member list by itself, because the device
 * that signed it is gone. The admin reads every name with its date, types the code of the list that a member reads to them from their Team
 * page, and signs exactly this list. Pure: no network, no timers; the host owns what is typed and busy. Texts: ./texts.
 */
import { S13 } from './texts';
import type { RepairChangesView } from './interface';

const day = (seconds: number): string => new Date(seconds * 1000).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });

export interface TeamListRepairProps {
  repair: RepairChangesView;
  typed: string;
  onType: (v: string) => void;
  onCheck: () => void;
  onSign: () => void;
  busy: boolean;
  /** The last typed code did not match. */
  wrong: boolean;
  /** The sentence of the last refusal, if any. */
  error: string | null;
  byPassword?: boolean;
}

export function TeamListRepair({ repair: r, typed, onType, onCheck, onSign, busy, wrong, error, byPassword }: TeamListRepairProps) {
  const closed = r.codeNeeded && !r.compared && r.triesLeft === 0;
  const canSign = !r.codeNeeded || r.compared;
  return (
    <section className="tm-stack" data-testid="list-repair">
      <h3 className="card-title">{S13.repairTitle}</h3>
      <p>{S13.repairIntro}</p>
      <div className="card tm-stack">
        <ul className="tm-stack" data-testid="repair-members" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {r.members.map(m => (
            <li key={m.did} data-testid="repair-member" style={{ overflowWrap: 'anywhere' }}>
              <div><strong>{m.name}</strong>{m.you ? ` ${S13.repairYou}` : ''}</div>
              <small>{S13.repairSince(day(m.since))}</small>
            </li>
          ))}
        </ul>
        {r.off.map(o => <p key={o.did} data-testid="repair-off">{o.reason === 'left' ? S13.repairLeft(o.name) : o.reason === 'removed' ? S13.repairRemoved(o.name) : S13.repairGone(o.name)}</p>)}
      </div>
      {closed && <p role="alert" data-testid="repair-closed" className="msg-error">{S13.repairClosed}</p>}
      {r.codeNeeded && !r.compared && !closed && (
        <form onSubmit={e => { e.preventDefault(); if (!busy && typed.trim()) onCheck(); }}>
          <p>{S13.repairAsk}</p>
          <div className="form-group">
            <label className="form-label" htmlFor="repair-typed">{S13.repairType}</label>
            <input id="repair-typed" data-testid="repair-typed" className="form-input" inputMode="numeric" autoComplete="off" autoCorrect="off" spellCheck={false}
              value={typed} onChange={e => onType(e.target.value)} disabled={busy} style={{ width: '100%', fontFamily: 'var(--font-mono, monospace)' }} />
          </div>
          {wrong && <p role="alert" data-testid="repair-wrong" className="msg-error">{S13.repairWrong} {S13.joinTriesLeft(r.triesLeft)}</p>}
          <button type="submit" data-testid="repair-check" className="btn btn-primary btn-full" disabled={busy || !typed.trim()}>{busy ? S13.joinChecking : S13.repairCheck}</button>
          <details data-testid="repair-no-code" style={{ marginTop: '0.75rem' }}>
            <summary style={{ cursor: 'pointer' }}>{S13.repairNoCodeTitle}</summary>
            <p style={{ margin: '0.5rem 0 0' }}>{S13.repairNoCode}</p>
          </details>
        </form>
      )}
      {canSign && (
        <>
          {!r.codeNeeded && <p data-testid="repair-alone"><strong>{S13.repairAlone}</strong></p>}
          {r.codeNeeded && <p role="status" data-testid="repair-matched" className="msg-success">{S13.repairMatched}</p>}
          <button type="button" data-testid="repair-sign" className="btn btn-primary btn-full" disabled={busy} onClick={onSign}>
            {busy ? (byPassword ? S13.joinBusyPassword : S13.giveBusy) : byPassword ? S13.changesResignPasswordButton : S13.changesResignButton}
          </button>
        </>
      )}
      {/* Only after the match: before it, and after a wrong code, nothing here may speak of signing. */}
      {r.codeNeeded && r.compared && <p data-testid="repair-wrong-name" style={{ color: 'var(--text-secondary)' }}>{S13.repairWrongName}</p>}
      {error && <p role="alert" data-testid="repair-error" className="msg-error">{error}</p>}
    </section>
  );
}

/** The code of the member list this gateway verified: what a member reads to an admin who set up a new computer. */
export function TeamListCode({ code, admin }: { code: string; /** The admin reads it to nobody: they can compare it. */ admin?: boolean }) {
  return (
    <div className="tm-stack" data-testid="list-code">
      <h4 className="card-title">{S13.listCodeTitle}</h4>
      <div><code className="mono" data-testid="list-code-digits" style={{ overflowWrap: 'anywhere' }}>{code}</code></div>
      <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>{admin ? S13.listCodeWhyAdmin : S13.listCodeWhy}</p>
    </div>
  );
}
