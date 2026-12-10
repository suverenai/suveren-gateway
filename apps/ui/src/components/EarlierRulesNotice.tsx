import { useCallback, useEffect, useState } from 'react';
import { spClient, type EarlierRules } from '../lib/sp-client';
import { GROW_TEXT } from '../lib/grow-texts';
import { profileDisplayName } from '@suveren/approval-card/lib/profile-display';

/**
 * Option B: the Team page's review of mandates signed under earlier rules — after a Personal workspace grew into
 * this team, or after admin changed hands. Backend truth only: the list and the notice are what the Authority Server
 * answers (`GET /api/groups/:id/earlier-rules`); an Authority Server without it answers 404 and nothing shows.
 *
 * The view follows the answer's `role`. Admin with an open notice: the notice, every listed mandate with "End", and "hide". A member: only their own
 * mandates flagged "sign again". Ending uses the existing revoke route (creator or team admin), history kept.
 */
export function EarlierRulesNotice({ teamId }: { teamId: string }) {
  const [rules, setRules] = useState<EarlierRules | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    spClient.getEarlierRules(teamId).then(setRules).catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, [teamId]);
  useEffect(() => { load(); }, [load]);
  // Admin may change hands in another browser or on the Authority Server: read again when the tab comes back.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  if (!rules) return error ? <div className="error-message">{error}</div> : null;
  // The Authority Server's answer decides which view this is, never a cached admin flag.
  const showAdmin = rules.role === 'admin' && rules.notice !== null;
  const showOwn = rules.role === 'member' && rules.mandates.length > 0;
  if (!showAdmin && !showOwn) return null;

  const end = async (id: string) => {
    if (!confirm('End this mandate? This cannot be undone. It stays in the history.')) return;
    setBusy(id);
    setError('');
    try {
      await spClient.revokeAttestation(id, GROW_TEXT.endReason);
      spClient.resyncGates().catch(() => {});
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to end the mandate');
    } finally {
      setBusy(null);
    }
  };
  const hide = async () => {
    setBusy('hide');
    setError('');
    try { await spClient.dismissEarlierRules(teamId); load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Failed to hide the notice'); }
    finally { setBusy(null); }
  };

  const title = showAdmin
    ? (rules.notice!.kind === 'grown' ? GROW_TEXT.grownTitle : GROW_TEXT.handoverTitle)
    : GROW_TEXT.ownSignAgainTitle;
  const body = showAdmin ? (rules.notice!.kind === 'grown' ? GROW_TEXT.grownBody : GROW_TEXT.handoverBody) : GROW_TEXT.signAgainLine;

  return (
    <div className="ob-part" data-testid="earlier-rules">
      <h3 className="ob-title">{title}</h3>
      <p className="ob-one">{body}</p>
      {error && <div className="error-message">{error}</div>}
      {rules.mandates.map(m => (
        <div key={m.authorizationId} className="su-row" data-testid="earlier-rules-row" style={{ padding: '0.5rem 0', borderTop: '1px solid var(--border)' }}>
          <div>
            <p className="ob-one" style={{ margin: 0 }}>
              <strong>{m.title || profileDisplayName(m.profileId)}</strong>
              {m.signAgain && <span className="ob-st" style={{ marginLeft: '0.5rem' }} data-testid="sign-again-tag">{GROW_TEXT.signAgainTag}</span>}
            </p>
            <p className="ob-lbl" style={{ margin: 0 }}>
              {[m.owner.name, m.commitmentMode, m.version ? `v${m.version}` : null, new Date(m.createdAt * 1000).toLocaleDateString()].filter(Boolean).join(' · ')}
            </p>
            {m.signAgain && showAdmin && <p className="ob-lbl" style={{ margin: 0 }}>{GROW_TEXT.signAgainLine}</p>}
          </div>
          <div className="ob-btns">
            <button type="button" className="ob-btn" disabled={busy !== null} onClick={() => void end(m.authorizationId)}>
              {busy === m.authorizationId ? GROW_TEXT.ending : GROW_TEXT.end}
            </button>
          </div>
        </div>
      ))}
      {showAdmin && (
        <div className="ob-btns is-inline is-tight">
          <button type="button" className="ob-btn" disabled={busy !== null} onClick={() => void hide()}>{GROW_TEXT.hide}</button>
        </div>
      )}
    </div>
  );
}
