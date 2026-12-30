import { useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { ResetGatewayPanel } from '../components/device/ResetGatewayPanel';
import { TopNav } from '../components/TopNav';
import { UpdateBanner } from '../components/UpdateBanner';
import { SimulationBanner } from '../components/SimulationBanner';
import { HumanOnlyNote } from '../components/HumanOnlyNote';
import { McpPortHeldBanner } from '../components/McpPortHeldBanner';
import { AuthorityServerInUseLine } from '../components/AuthorityServerInUse';
import { isAutomatedBrowser, AUTOMATION_REFUSAL } from '@suveren/approval-card/lib/automation';
import { DifferentAccountError, type DifferentAccountSummary } from '../lib/sp-client';
import { deviceClient } from '../lib/device-client';
import { hostText, HOSTED_AS_HOST } from '@suveren/approval-card/lib/as-host';

/**
 * The sign-in dialog's text when the gateway holds data locked with another key. With an unlock password: the approved
 * wording of before. On the old API-key sign-in the data may also be locked with the person's OWN key from before it
 * was renewed (V16), so it does not say "another account" (approved 2026-12-29, text round item 18 C).
 */
export function differentAccountText(storedLogins: number, passwordSet: boolean): string {
  const logins = `${storedLogins} stored login${storedLogins === 1 ? '' : 's'}`;
  return passwordSet
    ? `This gateway already holds data for another account (${logins}). To use it for someone else, choose \u201CStart over for someone else\u201D below.`
    : `This gateway's data is locked with another API key (${logins}). It may be another account's, or your own key from before it was renewed. ` +
      'To start over with this key, run `suveren-gateway reset-data` in a terminal on this computer. That deletes the stored logins.';
}

export function LoginPage() {
  const [apiKey, setApiKey] = useState('');
  const { login, isLoading, error, clearError, asHost, asUrl } = useAuth();
  // A company's own Authority Server has no public sign-up: the person gets an account from their administrator.
  const ownServer = asHost !== undefined && asHost !== HOSTED_AS_HOST;
  const [wipeWarning, setWipeWarning] = useState<DifferentAccountSummary | null>(null);
  const [passwordSet, setPasswordSet] = useState<boolean | null>(null);
  useEffect(() => {
    if (!wipeWarning) return;
    void deviceClient.passwordStatus().then(r => setPasswordSet(r.ok ? r.data.passwordSet : false));
  }, [wipeWarning]);

  // Where to create an account: the Authority Server this gateway uses (never a fixed one). Unknown: no link.
  const getStarted = asUrl ? `${asUrl.replace(/\/+$/, '')}/get-started` : undefined;

  // Automation that announces itself may not sign in (defense in depth — see lib/automation.ts).
  const automated = isAutomatedBrowser();
  const handleLogin = async () => {
    if (!apiKey.trim() || automated) return;
    clearError();
    try {
      // No explicit navigate('/') here: login() sets `user` partway through
      // (before its getGroups/refreshGroups tail), at which point AppRoutes
      // auto-redirects /login → /. An explicit navigate('/') after the full
      // await would fire late and clobber any route the user reached in the
      // meantime (e.g. bounce /integrations back to Dashboard).
      await login(apiKey);
    } catch (e) {
      if (e instanceof DifferentAccountError) {
        clearError();
        setWipeWarning(e.summary);
        return;
      }
      // Other errors are surfaced via context.error
    }
  };

  const handleCancelWipe = () => {
    setWipeWarning(null);
  };

  return (
    <>
      <TopNav />
      {/* Update check works pre-auth: /health is unauthenticated and the
          banner only shows the copyable upgrade command — no reason to make
          the user log in just to learn a new version exists. */}
      <UpdateBanner />
      <SimulationBanner />
      <div className="login-split">
        {/* LEFT: Protocol summary */}
        <div className="login-split-left">
          <div style={{ maxWidth: '28rem' }}>
            <h1 style={{ fontSize: 'clamp(2.25rem, 4vw, 3.25rem)', letterSpacing: '-0.03em', lineHeight: 1.1, marginBottom: '1.25rem' }}>
              Your agents, your intent, your rules.
            </h1>
            <p style={{ fontSize: '1.125rem', color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: '3rem' }}>
              The gateway runs on your machine, between your agents and the tools they use. Your signature. Your bounds. Your tickets.
            </p>
          </div>
        </div>

        {/* RIGHT: Login form */}
        <div className="login-split-right">
          <div style={{ width: '100%', maxWidth: '24rem' }}>
            <div style={{ textAlign: 'center', marginBottom: '2.5rem' }}>
              <div style={{ fontSize: '1.75rem', fontWeight: 700, marginBottom: '0.5rem' }}>Sign In</div>
              <div style={{ fontSize: '0.95rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                Enter your API key to manage mandates.
              </div>
            </div>

            {/* Another program holds the AI's port: signing in cannot finish, so say why here (re-check R1 F3, M1). */}
            <McpPortHeldBanner />
            <HumanOnlyNote what="sign-in" />
            {automated && <div className="error-message">{AUTOMATION_REFUSAL}</div>}
            {error && <div className="error-message">{error}</div>}

            <div className="form-group" style={{ marginBottom: '1.5rem' }}>
              <label className="form-label">API Key</label>
              <input
                className="form-input"
                type="password"
                placeholder="hap_sk_..."
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleLogin()}
                disabled={isLoading}
                style={{ padding: '0.75rem' }}
              />
              <div className="form-hint">{hostText('From your Suveren account.')}</div>
            </div>

            <button
              className="btn btn-primary btn-full btn-lg"
              onClick={handleLogin}
              disabled={isLoading || automated}
              style={{ marginBottom: '2rem' }}
            >
              {isLoading ? 'Signing in...' : 'Sign In'}
            </button>

            <AuthorityServerInUseLine asUrl={asUrl} />

            <ResetGatewayPanel />

            <div className="login-divider">New here?</div>

            <div style={{ textAlign: 'center', marginBottom: '2.5rem' }}>
              {ownServer ? (
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: 0, lineHeight: 1.5 }}>
                  {hostText('Create an account on Suveren, then come back to sign in.')}
                </p>
              ) : (<>
              <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '1rem', lineHeight: 1.5 }}>
                Create an account on Suveren,<br />then come back to sign in.
              </p>
              <a
                href={getStarted}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary btn-full"
                style={{ textDecoration: 'none' }}
              >
                Create Account
              </a>
              </>)}
            </div>

            <div style={{ paddingTop: '1.75rem', borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-tertiary)', marginBottom: '0.875rem' }}>
                Getting started
              </div>
              <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: 1.8 }}>
                {[
                  ownServer
                    ? hostText('Create an account at Suveren')
                    : <>Create an account at <a href={getStarted} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>Suveren</a></>,
                  'Join or create a team to get domain authority',
                  'Sign in here with your API key to start giving mandates',
                ].map((text, i) => (
                  <div key={i} style={{ display: 'flex', gap: '0.625rem', alignItems: 'baseline', marginBottom: i < 2 ? '0.5rem' : 0 }}>
                    <span style={{ color: 'var(--accent)', fontWeight: 700, fontSize: '0.95rem' }}>{i + 1}.</span>
                    {text}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {wipeWarning && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="wipe-warning-title"
          style={{
            position: 'fixed', inset: 0, background: 'color-mix(in srgb, var(--bg-main) 70%, transparent)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            zIndex: 1000, padding: '1rem',
          }}
          onClick={handleCancelWipe}
        >
          <div
            className="card"
            onClick={e => e.stopPropagation()}
            style={{ maxWidth: 520, width: '100%', margin: 0 }}
          >
            <h3 id="wipe-warning-title" className="card-title" style={{ marginBottom: '0.5rem' }}>
              Sign in with a different account?
            </h3>
            <p style={{ fontSize: '0.875rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }} data-testid="wipe-warning-text">
              {passwordSet === null ? '' : differentAccountText(wipeWarning.credentialCount, passwordSet).split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
              <button
                className="btn btn-ghost"
                onClick={handleCancelWipe}
                disabled={isLoading}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
