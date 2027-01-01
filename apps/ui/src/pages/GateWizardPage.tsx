import { BoundsCutNotice } from '../components/BoundsCutNotice';
import type { BoundCut } from '@suveren/approval-card/lib/profile-upgrade';
import { useState, useEffect, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { spClient, type ProfileConfig } from '../lib/sp-client';
import { StepIndicator } from '../components/StepIndicator';
import { SkelLine, SkelBlock, SkelButton, SkelArea } from '@suveren/approval-card/components/LoadGate';
import { ContextStrip } from '../components/ContextStrip';
import { BoundsEditor } from '../components/BoundsEditor';
import { AssistantChatPanel } from '../components/AssistantChatPanel';
import { BottomSheet } from '../components/BottomSheet';
import { profileDisplayName } from '@suveren/approval-card/lib/profile-display';
import { resolveAdvisoryLinks, type AdvisoryGrant } from '../lib/advisory-links';
import type { AgentProfile, AgentBoundsParams, AgentScopeParams } from '@hap/core';

import { OLD_INTENT_UNREAD, OLD_LIMITS_UNREAD, OLD_OTHER_THAN_SEEN, OLD_SCOPE_UNREAD } from '../lib/give-again-texts';
import { intentPlaceholder, intentReady, STARTER_UNCHANGED_HINT } from '../lib/intent-placeholder';

interface AuthData {
  profileId: string;
  groupId?: string;
  groupName?: string;
  domain: string;
  /** Set by AuthorizePicker — the personal workspace has a groupId too. */
  isPersonal?: boolean;
  /** The integration's starter text for the intent (manifest / built-in `intentHint`). */
  intentHint?: string;
}

/** A grant the intent cross-check compared against (for the clickable popup). */
type ComparedGrant = AdvisoryGrant;

/** Render advisory text with clickable references to the grants it compared.
 *  The resolution (which text becomes which link) is pure and unit-tested in
 *  advisory-links.ts; here we only map the resolved segments to React nodes. */
function renderAdvisory(
  text: string,
  grants: ComparedGrant[],
  onOpen: (matched: ComparedGrant[]) => void,
  profileLabel: string,
): ReactNode {
  return resolveAdvisoryLinks(text, grants, profileLabel).map((seg, i) => {
    if (!seg.matched) return <span key={i}>{seg.text}</span>;
    const list = seg.matched;
    return (
      <button
        key={i}
        type="button"
        onClick={() => onOpen(list)}
        style={{
          background: 'none', border: 'none', padding: 0, cursor: 'pointer',
          color: 'var(--accent)', textDecoration: 'underline', font: 'inherit',
        }}
      >
        {seg.label}
      </button>
    );
  });
}

export function GateWizardPage() {
  // Item 77: limits carried from the old mandate that this area does not allow as they were (said, never cut silently).
  const [boundsCut, setBoundsCut] = useState<BoundCut[]>([]);
  /** Give again of a mandate given on a removed device: what of the old one this computer could not read, said where the person fills it in. */
  const [oldUnread, setOldUnread] = useState({ limits: false, scope: false, intent: false, other: false });
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialStep = Number(searchParams.get('step')) || 2;
  const [authData, setAuthData] = useState<AuthData | null>(null);
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  const [step, setStep] = useState(initialStep); // 2=scope+limits, 3=intent
  const [bounds, setBounds] = useState<AgentBoundsParams | null>(null);
  const [context, setContext] = useState<AgentScopeParams | null>(null);
  // Display names from scope discovery (value → label per context field);
  // stored with the local gate entry so IDs render as names everywhere.
  const [contextLabels, setContextLabels] = useState<Record<string, Record<string, string>>>({});
  const [intent, setIntent] = useState('');
  const [chatOpenMobile, setChatOpenMobile] = useState(false);
  // The AI helper beside the intent only exists with an AI assistant set up
  // (Settings) — without one it is an empty box. null until known.
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  // Team profile config — null when not in team mode or no config set
  const [profileConfig, setProfileConfig] = useState<ProfileConfig | null>(null);
  // Resolved display names for approver userIds
  const [approverNames, setApproverNames] = useState<string[]>([]);
  // Display name of the team admin
  const [adminName, setAdminName] = useState<string | undefined>(undefined);
  // On-demand intent cross-check (Phase 2) — advisory result vs existing grants
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewResult, setReviewResult] = useState<string | null>(null);
  const [reviewNote, setReviewNote] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewGrants, setReviewGrants] = useState<ComparedGrant[]>([]);
  const [popupGrants, setPopupGrants] = useState<ComparedGrant[] | null>(null);

  useEffect(() => {
    const stored = sessionStorage.getItem('agentAuth');
    if (!stored) { navigate('/mandates?new=1'); return; }
    const data: AuthData = JSON.parse(stored);
    setAuthData(data);
    spClient.getCredential('ai-config')
      .then(c => setAiConfigured(c.configured))
      .catch(() => setAiConfigured(false));

    // Restore previous selections if user navigated back
    const gateStored = sessionStorage.getItem('agentGate');
    let restoredIntent = false;
    if (gateStored) {
      const gate = JSON.parse(gateStored);
      if (gate.bounds) setBounds(gate.bounds);
      if (gate.context) setContext(gate.context);
      if (gate.gateContent?.intent) { setIntent(gate.gateContent.intent); restoredIntent = true; }
      if (Array.isArray(gate.boundsCut)) setBoundsCut(gate.boundsCut);
      setOldUnread({ limits: gate.oldLimitsUnread === true, scope: gate.oldScopeUnread === true, intent: gate.oldIntentUnread === true, other: gate.oldOtherThanSeen === true });
    }
    // The integration's starter text is real text in the field from the start, ready to edit (owner, 2026-12-30: as a
    // placeholder it looked like text, and the first key cleared all of it). A restored intent (Back, Give again) wins.
    // Unchanged it still is not the intent: Continue stays off (intentReady).
    if (!restoredIntent && data.intentHint?.trim()) setIntent(data.intentHint);

    spClient.getProfile(data.profileId)
      .then(p => setProfile(p))
      .catch(() => navigate('/mandates?new=1'))
      .finally(() => setLoading(false));

    // Fetch team profile config when in team mode
    if (data.groupId) {
      Promise.all([
        spClient.getTeamProfileConfig(data.groupId, data.profileId).catch(() => null),
        spClient.getGroupById(data.groupId).catch(() => null),
        spClient.listUsers().catch(() => []),
      ]).then(([config, groupData, users]) => {
        setProfileConfig(config);
        if (config) {
          // Layered name resolution: enriched group members first (when SP
          // is freshly deployed), global users list fallback (works on
          // older SP deployments).
          const map = new Map<string, string>();
          for (const u of users) {
            const label = u.name && u.email ? `${u.name} (${u.email})` : (u.name || u.email || u.id);
            map.set(u.id, label);
          }
          const groupMembers =
            (groupData as { members?: Array<{ userId?: string; id?: string; name?: string; email?: string; role?: string }> })?.members ?? [];
          for (const m of groupMembers) {
            const id = m.userId ?? m.id;
            if (!id) continue;
            if (m.name && m.email) map.set(id, `${m.name} (${m.email})`);
            else if (m.name) map.set(id, m.name);
          }
          const names = (config.approvers ?? []).map(id => map.get(id) ?? id);
          setApproverNames(names);
          // Admin display name — used by the hard-ceiling footer in BoundsEditor.
          const adminEntry = groupMembers.find(m => m.role === 'admin');
          if (adminEntry) {
            const adminId = adminEntry.userId ?? adminEntry.id;
            if (adminId) setAdminName(map.get(adminId) ?? adminEntry.name);
          }
        }
      });
    }
  }, [navigate]);

  const boundsString = bounds
    ? Object.entries(bounds)
        .filter(([k]) => k !== 'profile' && k !== 'path')
        .map(([k, v]) => `${k} = ${v}`)
        .join(', ')
    : '';

  const handleBoundsConfirm = (
    b: AgentBoundsParams,
    c: AgentScopeParams,
    labels?: Record<string, Record<string, string>>,
  ) => {
    setBounds(b);
    setContext(c);
    if (labels) setContextLabels(labels);
    setStep(3);
  };

  /** The starter text: the integration's own (in the field from the start, to edit), else the generic placeholder. */
  const starter = intentPlaceholder(authData?.intentHint);
  /** True when the person has written something of their own. The starter text alone never counts as the intent
   *  (it is signed as the person's words); copied in, it has to be changed first. Gates Continue. */
  const intentChanged = intentReady(intent, starter);
  const starterUnchanged = intent.trim() !== '' && !intentChanged;
  /** What the AI helper is told the person's draft is: nothing while the field holds only the starter text unchanged
   *  (the person did not write it). */
  const aiDraftText = intentChanged ? intent : '';

  const handleApplyDraft = (text: string) => {
    if (intentChanged && !confirm('Replace your current intent with the AI draft?')) return;
    setIntent(text);
  };

  const handleIntentNext = () => {
    const ttlConfig = profile?.ttl;
    const gateContent = { intent };
    // Spread the stored gate FIRST: templates and Copy/Edit stash pass-through
    // fields there (templateMode, templateTtl) that the review step prefills
    // from. Rebuilding the object from scratch here silently dropped them —
    // review-mode templates and edited grants always landed as "automatic"
    // with the default duration.
    const stored = JSON.parse(sessionStorage.getItem('agentGate') ?? '{}') as Record<string, unknown>;
    sessionStorage.setItem('agentGate', JSON.stringify({ ...stored, bounds, context, contextLabels, gateContent, ttlConfig }));
    navigate('/mandates/new/sign');
  };

  const handleCheckIntent = async () => {
    if (!authData) return;
    setReviewLoading(true);
    setReviewResult(null);
    setReviewNote(null);
    setReviewError(null);
    setReviewGrants([]);
    setPopupGrants(null);
    try {
      const r = await spClient.aiIntentReview({
        profileId: authData.profileId,
        newIntent: intent,
        context: context ?? undefined,
      });
      setReviewGrants(r.grants ?? []);
      if (!r.success) setReviewError(r.error ?? 'Check failed.');
      else if (r.review) setReviewResult(r.review);
      else setReviewNote(r.note ?? 'No other mandates on this profile to compare against.');
    } catch (e) {
      setReviewError(e instanceof Error ? e.message : 'Check failed.');
    } finally {
      setReviewLoading(false);
    }
  };

  // Editing the intent invalidates a prior review.
  const handleIntentChange = (text: string) => {
    setIntent(text);
    if (reviewResult || reviewNote || reviewError) {
      setReviewResult(null);
      setReviewNote(null);
      setReviewError(null);
      setReviewGrants([]);
      setPopupGrants(null);
    }
  };

  if (loading || !authData || !profile) {
    // DEC-98: the step bar stays (it is known), the context strip and the step's card are greyed out until loaded.
    return (
      <>
        <StepIndicator currentStep={step} onStepClick={() => {}} />
        <SkelArea>
          <div data-testid="wizard-skeleton" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <SkelBlock h="2.75rem" radius="0.5rem" />
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <SkelLine w="35%" h="1.05rem" />
              <SkelLine w="80%" />
              <SkelBlock h="3.25rem" radius="0.5rem" />
              <SkelBlock h="3.25rem" radius="0.5rem" />
              <SkelBlock h="3.25rem" radius="0.5rem" />
              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                <SkelButton w="6rem" />
                <SkelButton w="8rem" />
              </div>
            </div>
          </div>
        </SkelArea>
      </>
    );
  }

  return (
    <>
      <StepIndicator currentStep={step} onStepClick={s => { if (s >= 2) setStep(s); }} />

      {/* Context strip */}
      <ContextStrip
        profileId={authData.profileId}
        bounds={boundsString || undefined}
        groupName={authData.groupName}
        domain={authData.domain}
      />

      {/* Step 2: Bounds */}
      {step === 2 && (
        <div className="card">
          <BoundsCutNotice cuts={boundsCut} profile={profile} />
          {oldUnread.other && <div className="hint-box" role="note" data-testid="old-other-than-seen">{OLD_OTHER_THAN_SEEN}</div>}
          {!oldUnread.other && oldUnread.limits && <div className="hint-box" role="note" data-testid="old-limits-unread">{OLD_LIMITS_UNREAD}</div>}
          {!oldUnread.other && oldUnread.scope && <div className="hint-box" role="note" data-testid="old-scope-unread">{OLD_SCOPE_UNREAD}</div>}
          <BoundsEditor
            profile={profile}
            onConfirm={handleBoundsConfirm}
            onCancel={() => navigate('/mandates?new=1')}
            initialBounds={bounds || undefined}
            initialContext={context || undefined}
            profileConfig={profileConfig}
            approverNames={approverNames}
            adminName={adminName}
            workspace={{ groupId: authData.groupId, isPersonal: authData.isPersonal }}
          />
        </div>
      )}

      {/* Step 3: Intent */}
      {step === 3 && (
        <div className={`intent-layout${aiConfigured ? '' : ' no-chat'}`}>
          {/* LEFT — AI chat (hidden on ≤768px; reachable via floating button + bottom sheet).
              `tool` = dashed treatment: a helper, neither your content nor a record.
              Only with an AI assistant set up — otherwise the document takes the width. */}
          {aiConfigured && <div className="card intent-pane chat tool">
            <AssistantChatPanel
              target={{
                kind: 'intent',
                profileId: authData.profileId,
                bounds: boundsString || undefined,
              }}
              currentText={aiDraftText}
              onApply={handleApplyDraft}
            />
          </div>}

          {/* RIGHT — the document, the centerpiece */}
          <div className="card intent-pane document">
            <h3 className="card-title">What should your agent know?</h3>
            {!oldUnread.other && oldUnread.intent && <div className="hint-box" role="note" data-testid="old-intent-unread" style={{ marginBottom: '0.75rem' }}>{OLD_INTENT_UNREAD}</div>}

            <div className="field-editable" style={{ marginBottom: 0 }}>
              <div className="field-label"><span className="pen">✎</span> Intent — your words, signed with the grant</div>
              <textarea
                className="intent-textarea"
                aria-label="Intent"
                value={intent}
                // Only without an integration starter text: the generic template stays a placeholder.
                placeholder={authData.intentHint?.trim() ? undefined : starter}
                onChange={e => handleIntentChange(e.target.value)}
              />
              <div className="intent-field-foot">
                <div className="char-counter">{intent.length} / 2000</div>
              </div>
              {starterUnchanged && (
                <p className="intent-ai-hint" id="intent-starter-unchanged" role="status" data-testid="intent-starter-unchanged">{STARTER_UNCHANGED_HINT}</p>
              )}
            </div>
            {aiConfigured === false && (
              <p className="intent-ai-hint">
                <Link to="/settings#ai-assistant">Set up an AI assistant in Settings</Link> to get help writing this.
              </p>
            )}

            {/* On-demand semantic cross-check against existing grants (Phase 2) —
                an AI call, so only with an AI assistant set up. */}
            {aiConfigured && <div style={{ marginTop: '0.5rem' }}>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: '0.8rem', padding: '0.4rem 0.75rem' }}
                onClick={handleCheckIntent}
                disabled={reviewLoading || !intentChanged}
              >
                {reviewLoading ? 'Checking…' : 'Check against my other grants'}
              </button>

              {reviewError && (
                <div className="hint-box" role="note" style={{ marginTop: '0.5rem', borderLeft: '3px solid var(--text-primary)' }}>
                  <span className="hint-icon" aria-hidden="true">!</span>
                  <div className="hint-body">{reviewError}</div>
                </div>
              )}
              {reviewNote && (
                <div className="hint-box" role="note" style={{ marginTop: '0.5rem' }}>
                  <span className="hint-icon" aria-hidden="true">i</span>
                  <div className="hint-body">{reviewNote}</div>
                </div>
              )}
              {reviewResult && (
                <div className="hint-box" role="note" style={{ marginTop: '0.5rem' }}>
                  <span className="hint-icon" aria-hidden="true">i</span>
                  <div className="hint-body">
                    <div className="hint-head">Intent review (advisory)</div>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{renderAdvisory(reviewResult, reviewGrants, setPopupGrants, profileDisplayName(authData.profileId))}</div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-tertiary)', marginTop: '0.4rem' }}>
                      Checked with your configured assistant. AI surfaces reality — you decide.
                    </div>
                  </div>
                </div>
              )}
            </div>}

            <div className="intent-footer">
              <button className="btn btn-ghost" onClick={() => setStep(2)}>Back</button>
              <button
                className="btn btn-primary intent-continue-btn"
                onClick={handleIntentNext}
                disabled={!intentChanged}
                aria-describedby={starterUnchanged ? 'intent-starter-unchanged' : undefined}
              >
                Continue to Review
              </button>
            </div>

            {/* Encryption notice — informational hint box below the action */}
            {(profileConfig?.approvers?.length ?? 0) > 0 && (
              <div className="hint-box" role="note">
                <span className="hint-icon" aria-hidden="true">i</span>
                <div className="hint-body">
                  <div className="hint-head">
                    Visible to {approverNames.length > 0 ? approverNames.join(', ') : 'the configured approvers'}
                  </div>
                  Your intent will be encrypted and shared with{' '}
                  {approverNames.length > 0 ? approverNames.join(', ') : 'this profile\'s required approvers'}.
                  Only they can decrypt it &mdash; your Authority Server cannot.
                  Each approver stores a copy as their accountability record.
                </div>
              </div>
            )}
          </div>

          {/* Mobile-only floating help button + bottom sheet (only with an AI assistant) */}
          {aiConfigured && <>
          <button
            type="button"
            className="floating-help"
            onClick={() => setChatOpenMobile(true)}
            aria-label="Open intent assistant"
          >
            Get help with intent
          </button>

          <BottomSheet
            open={chatOpenMobile}
            onClose={() => setChatOpenMobile(false)}
            ariaLabel="Intent assistant"
          >
            <AssistantChatPanel
              target={{
                kind: 'intent',
                profileId: authData.profileId,
                bounds: boundsString || undefined,
              }}
              currentText={aiDraftText}
              onApply={(text) => {
                handleApplyDraft(text);
                setChatOpenMobile(false);
              }}
            />
          </BottomSheet>
          </>}

          {/* Popup: the existing authorization(s) the advisory refers to. A
              scope can match more than one grant (scope is not unique), so we
              show every match rather than guessing one. */}
          {popupGrants && (
            <div
              className="modal-backdrop"
              onClick={e => e.target === e.currentTarget && setPopupGrants(null)}
            >
              <div className="modal">
                <div className="modal-header">
                  <h3 className="modal-title">
                    {popupGrants.length > 1
                      ? `Existing mandates (${popupGrants.length})`
                      : 'Existing mandate'}
                  </h3>
                  <button className="modal-close" onClick={() => setPopupGrants(null)}>&times;</button>
                </div>
                <div className="modal-body">
                  {popupGrants.map((g, gi) => (
                    <div
                      key={gi}
                      style={{
                        marginBottom: gi < popupGrants.length - 1 ? '1rem' : 0,
                        paddingBottom: gi < popupGrants.length - 1 ? '1rem' : 0,
                        borderBottom: gi < popupGrants.length - 1 ? '1px solid var(--border)' : 'none',
                      }}
                    >
                      <div style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '0.25rem' }}>Scope</div>
                      <div style={{ marginBottom: '0.75rem' }}>{g.scope}</div>

                      <div style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '0.25rem' }}>Intent</div>
                      <div style={{ whiteSpace: 'pre-wrap', marginBottom: '0.75rem' }}>{g.intent?.trim() || '(no intent recorded)'}</div>

                      {Object.entries(g.bounds).filter(([k]) => k !== 'profile' && k !== 'path').length > 0 && (
                        <>
                          <div style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '0.25rem' }}>Limits</div>
                          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                            {Object.entries(g.bounds)
                              .filter(([k]) => k !== 'profile' && k !== 'path')
                              .map(([k, v]) => `${k}: ${v}`)
                              .join(' · ')}
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
