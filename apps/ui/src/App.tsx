import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';

/** Forward a pre-v0.7 address to its new path, keeping the query string (e.g. ?highlight=, ?step=). */
function Forward({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} replace />;
}
import { useEffect, useRef, useState } from 'react';
import { deviceClient } from './lib/device-client';
import { setHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { useUpdateCheck } from './hooks/useUpdateCheck';
import { shouldReloadAfterUpdate } from './lib/reload-after-update';
import { EventSourceProvider, useSSEEvent } from './contexts/EventSourceContext';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';
import { OnboardingPage } from './pages/OnboardingPage';
import { DashboardPage } from './pages/DashboardPage';
import { GateWizardPage } from './pages/GateWizardPage';
import { AgentReviewPage } from './pages/AgentReviewPage';
import { IntegrationsPage } from './pages/IntegrationsPage';
import { GroupsPage } from './pages/GroupsPage';
import { AuthorizationsPage } from './pages/AuthorizationsPage';
import { AuditPage } from './pages/AuditPage';
import { BlockedPage } from './pages/BlockedPage';
import { SettingsServicesPage } from './pages/SettingsServicesPage';
import { ProposalReviewPage } from './pages/ProposalReviewPage';
import { AgentBriefPage } from './pages/AgentBriefPage';
import { ReportsPage } from './pages/ReportsPage';
import { UnlockPage, UnlockSkeleton } from './components/device/UnlockScreen';
import { SetupPage } from './components/device/SetupScreens';
import { StartPage, LoginOrStart } from './components/device/StartScreens';
import { CheckKeyPage } from './components/device/CheckKeyScreens';
import { SetPasswordPage } from './components/device/PasswordScreen';
import { RecoverPage } from './components/device/RecoverScreens';
import { ConfirmationHost } from './components/device/ConfirmChange';
import { AddPhonePage, DevicesPage } from './components/device/PairingPages';
import { offerSetUp, resetSetUpOffer } from './lib/access';
import { spClient } from './lib/sp-client';
import { AsConfiguredGate } from './components/device/NoAuthorityServer';

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { user, mode, domain, access, deviceKeysSwitch, passwordSet } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  // Personal mode: always has domain='owner', skip onboarding
  // Team mode: show onboarding if no domain set (no group joined yet). With device keys on and no unlock password
  // yet, the computer's own set-up comes first: the onboarding would otherwise push the one-time offer aside.
  if (mode === 'team' && !domain) {
    const offer = offerSetUp({ access: access ?? 'legacy', switchOn: deviceKeysSwitch, passwordSet }, Boolean(spClient.getApiKey()) && !spClient.hasPageSession());
    return <Navigate to={offer ? '/device-password' : '/onboarding'} replace />;
  }
  return <>{children}</>;
}

export function AppRoutes() {
  const { user, access, deviceKeysSwitch, passwordSet, pageSessionOpen, handleSessionLocked, refreshGroups } = useAuth();
  const navigate = useNavigate();

  // A gateway with device keys on and no unlock password offers the password once after the account-key sign-in
  // (screen 1). Never forced, never on a gateway without the switch, never again until the next sign-in.
  const offered = useRef(false);
  useEffect(() => {
    if (!user) { offered.current = false; resetSetUpOffer(); return; }
    if (offered.current) return;
    if (offerSetUp({ access: access ?? 'legacy', switchOn: deviceKeysSwitch, passwordSet }, Boolean(spClient.getApiKey()) && !spClient.hasPageSession())) {
      offered.current = true;
      navigate('/device-password');
    }
  }, [user, access, deviceKeysSwitch, passwordSet, navigate]);

  // An update restarts the gateway and signs everyone out, which takes down the banner that reloads a
  // stale tab. So while signed out, a tab running an older build reloads itself. Nothing is lost: the key
  // lives only in memory and is already gone.
  const { serverRestarted } = useUpdateCheck({ signedOut: !user });
  useEffect(() => {
    if (shouldReloadAfterUpdate({ signedIn: !!user, serverRestarted })) window.location.reload();
  }, [user, serverRestarted]);

  // The gateway locked ITSELF (AS session ended: 30-day expiry, or revoked)
  // — return to the sign-in screen with a reason, exactly like the UI
  // already does for a plain logout, but without calling /auth/logout
  // (the session that call would use is the one that just ended).
  useSSEEvent('session-locked', (payload) => {
    const { message, reason } = (payload as { message?: string; reason?: string } | null) ?? {};
    handleSessionLocked(message, reason);
  });

  // WS3 (work-plan "Added 2026-10-11 — an account is Personal OR in one
  // team"): re-read the active workspace the moment membership can have
  // changed through THIS gateway's own proxy (join/withdraw/leave/create —
  // see control-plane/src/index.ts's proxyRes handler), so the header pill
  // and every mandate list reflect it immediately rather than waiting for
  // the next tab refocus (AuthContext's own visibilitychange fallback).
  useSSEEvent('team-membership-changed', () => {
    void refreshGroups();
  });

  return (
    <>
    <Routes>
      {/* A gateway with an unlock password is opened by the password or Touch ID; every other gateway keeps the account-key sign-in. */}
      <Route path="/login" element={user ? <Navigate to="/" replace /> : access === 'password' ? <UnlockPage /> : access === null ? <UnlockSkeleton pageUnknown /> : <LoginOrStart switchOn={deviceKeysSwitch}><LoginPage /></LoginOrStart>} />
      {/* DEC-93: a gateway nobody has used yet starts here, at Connect, without an account key. */}
      <Route path="/start" element={user ? <Navigate to="/" replace /> : <StartPage />} />
      <Route path="/device-password" element={user ? <SetPasswordPage /> : <Navigate to="/login" replace />} />
      {/* After the start access (DEC-93) the page has its session before anyone is signed in: set-up signs in at its end. */}
      <Route path="/device-setup" element={(user || pageSessionOpen) && access === 'password' ? <SetupPage /> : <Navigate to="/login" replace />} />
      <Route path="/device-check-key" element={user && access === 'password' ? <CheckKeyPage /> : <Navigate to="/login" replace />} />
      <Route path="/device-recovery-code" element={user && access === 'password' ? <RecoverPage kind="rotate" onBack={() => navigate('/settings')} /> : <Navigate to="/login" replace />} />
      <Route path="/onboarding" element={user ? <OnboardingPage /> : <Navigate to="/login" replace />} />
      <Route element={
        <AuthGuard>
          <AppShell />
        </AuthGuard>
      }>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/mandates" element={<AuthorizationsPage />} />
        <Route path="/mandates/new/intent" element={<GateWizardPage />} />
        <Route path="/mandates/new/sign" element={<AgentReviewPage />} />
        <Route path="/integrations" element={<IntegrationsPage />} />
        <Route path="/team" element={<GroupsPage />} />
        <Route path="/tickets" element={<AuditPage />} />
        <Route path="/blocked" element={<BlockedPage />} />
        <Route path="/approvals" element={<ProposalReviewPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        {/* Pre-v0.7 addresses: bookmarks and links already sent keep working. */}
        <Route path="/agent/new" element={<Navigate to="/mandates?new=1" replace />} />
        <Route path="/agent/gate" element={<Forward to="/mandates/new/intent" />} />
        <Route path="/agent/review" element={<Forward to="/mandates/new/sign" />} />
        <Route path="/authorizations" element={<Forward to="/mandates" />} />
        <Route path="/groups" element={<Forward to="/team" />} />
        <Route path="/audit" element={<Forward to="/tickets" />} />
        <Route path="/proposals" element={<Forward to="/approvals" />} />
        <Route path="/agent-brief" element={<AgentBriefPage />} />
        <Route path="/settings" element={<SettingsServicesPage />} />
        {/* Pairing with the phone app (device keys): the list of devices and "Add a phone". Both leave for / with the switch off. */}
        <Route path="/devices" element={<DevicesPage />} />
        <Route path="/devices/add-phone" element={<AddPhonePage />} />
        {/* Redirect old routes */}
        <Route path="/settings/services" element={<Navigate to="/settings" replace />} />
        <Route path="/deploy" element={<Navigate to="/integrations" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    <ConfirmationHost />
    </>
  );
}

/**
 * The gateway's platform (macOS or Windows) names this computer's own confirmation on every screen: "Touch ID" or "Windows Hello"
 * (lib/platform-words.ts). Asked once, of the gateway (no session needed), never of the browser; the app renders again when it is known.
 */
function useHelperPlatform(): void {
  const [, setKnown] = useState(false);
  useEffect(() => {
    let live = true;
    void deviceClient.platformStatus().then(r => {
      if (live && r.ok && setHelperPlatform((r.data as { platform?: unknown }).platform)) setKnown(true);
    }, () => { /* an older gateway or none: the Mac words stay */ });
    return () => { live = false; };
  }, []);
}

export default function App() {
  useHelperPlatform();
  return (
    <BrowserRouter>
      {/* No Authority Server set: only the screen that says how to set one; nothing else of the app starts. */}
      <AsConfiguredGate>
        <AuthProvider>
          <EventSourceProvider>
            <AppRoutes />
          </EventSourceProvider>
        </AuthProvider>
      </AsConfiguredGate>
    </BrowserRouter>
  );
}
