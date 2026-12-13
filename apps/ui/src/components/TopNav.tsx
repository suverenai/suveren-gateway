import { useAuth } from '../contexts/AuthContext';
import { ThemeToggle } from '@suveren/approval-card/components/ThemeToggle';
import { useUpdateCheck } from '../hooks/useUpdateCheck';
import { useWorkspacePolicy } from '../hooks/useWorkspacePolicy';
import { BrandMark } from './BrandMark';

/** Render the gateway's running version compactly. Docker stamps a
 *  full git SHA into HAP_BUILD_SHA — show the short 7-char form so it
 *  fits in the nav. npm passes a semver string ("0.1.4") which is
 *  already short. Empty until /health responds. */
function formatVersion(v: string): string {
  if (!v) return '';
  if (v === 'dev') return 'dev';
  if (/^[0-9a-f]{40}$/i.test(v)) return v.slice(0, 7); // git SHA
  return v;
}


/** The product name and the running version: the left of the top bar, signed in or not. */
function LogoGroup() {
  const { version, updateAvailable, latestVersion } = useUpdateCheck();
  const versionLabel = formatVersion(version);
  return (
    <div className="logo-group">
      <BrandMark size={20} />
      <span className="logo">Suveren</span>
      <span className="version-badge">Local Gateway</span>
      {versionLabel && (
        <span
          className="gw-version"
          title={updateAvailable && latestVersion
            ? `Running v${versionLabel} — v${latestVersion} is available`
            : 'Running gateway version'}
          data-stale={updateAvailable ? 'true' : undefined}
        >
          v{versionLabel}{updateAvailable && latestVersion ? ` → ${latestVersion}` : ''}
        </span>
      )}
    </div>
  );
}

/**
 * The bar of a page that has no sign-in state at all (no Authority Server set: components/device/NoAuthorityServer.tsx).
 * The same bar as the signed-out sign-in screens: name, version, theme switch. Needs no AuthContext.
 */
export function BrandBar() {
  return (
    <nav className="top-nav">
      <div className="top-nav-inner">
        <LogoGroup />
        <div className="nav-spacer" />
        <div className="nav-actions nav-actions-desktop">
          <ThemeToggle />
        </div>
      </div>
    </nav>
  );
}

interface TopNavProps {
  onMenuToggle?: () => void;
}

export function TopNav({ onMenuToggle }: TopNavProps) {
  const { user, logout, mode, activeTeam } = useAuth();
  const { managed } = useWorkspacePolicy();
  // WS3 (work-plan "Added 2026-10-11 — an account is Personal OR in one
  // team"): no picker — the gateway shows the account's OWN workspace,
  // taken from the Authority Server (AuthContext.refreshGroups), never a
  // locally-chosen one. Managed installs (IT policy `Team`) append the
  // same "set by your IT" wording Settings already uses for other locked
  // keys, since the value here isn't something this gateway's own UI could
  // have offered to change anyway.
  const workspaceLabel = mode === 'team' && activeTeam ? `Team ${activeTeam.name}` : 'Personal';

  return (
    <nav className="top-nav">
      <div className="top-nav-inner">
        {/* The running version sits with the product name, not in the actions
            cluster, and shows whether or not anyone is signed in — it is a
            property of this gateway, and it is most useful WHILE working (the
            old placement showed it only on the login screen).

            The group/domain pair that used to live in the user chip is gone: it
            was repeated verbatim in the sidebar's "Active context", and the
            second copy was a raw UUID, which is the least readable thing that
            was on the page. */}
        <LogoGroup />
        <div className="nav-spacer" />
        <div className="nav-actions nav-actions-desktop">
          {user ? (
            <>
              <span
                className="workspace-pill"
                data-managed={managed ? 'true' : undefined}
                title={managed ? `${workspaceLabel} — set by your IT` : workspaceLabel}
              >
                {workspaceLabel}{managed && <span className="workspace-pill-it"> · set by your IT</span>}
              </span>
              <span className="user-chip">
                <strong>{user.name}</strong>
              </span>
              <ThemeToggle />
              <button className="nav-logout" onClick={logout}>Logout</button>
            </>
          ) : (
            <ThemeToggle />
          )}
        </div>
        {user && onMenuToggle && (
          <button className="mobile-menu-btn" onClick={onMenuToggle} aria-label="Menu">
            {'\u2630'}
          </button>
        )}
      </div>
    </nav>
  );
}
