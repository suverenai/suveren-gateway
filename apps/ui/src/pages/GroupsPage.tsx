import { TileList, TileRow } from '@suveren/approval-card/components/TileRows';
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { spClient } from '../lib/sp-client';
import { JoinRequestsHost, ListMemberHost } from '../components/device/JoinHosts';
import { TeamChangesHost } from '../components/device/TeamChangesHost';
import { useDeviceChain } from '../lib/use-device-chain';
import { ObTypeLine, ObFold, useFoldAccordion } from '@suveren/approval-card/components/ObjectCard';
import { TEAM_INVITE, teamInviteCodeOf } from '../lib/team-invite';
import { joinErrorText } from '@suveren/approval-card/mandate-screens';
import { TEAM_ONLY_NO_TEAM, groupsView, hasPersonalWorkspace, offerLeave } from '../lib/team-only';
import { EarlierRulesNotice } from '../components/EarlierRulesNotice';
import { GROW_TEXT } from '../lib/grow-texts';
import { teamMembersOf, type TeamMemberRow } from '../lib/team-members';

interface GroupDetail {
  id: string;
  name: string;
  members: TeamMemberRow[];
}

/**
 * Read-only team context surface in the gateway. Team CRUD (create / join /
 * member admin / profile-config) lives on the Service Provider dashboard.
 * The gateway shows the user's current team membership, the team's invite
 * code for its admin (to copy and pass on), and a Leave action. Linking out
 * keeps the gateway focused on agent operations.
 */
export function GroupsPage() {
  const { activeTeam, activeMembership, refreshGroups, user } = useAuth();
  const navigate = useNavigate();
  const accordion = useFoldAccordion<HTMLElement>();
  const deviceChain = useDeviceChain();
  const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null);
  // Read the members again after an add or a removal on this page: the box shows the server's answer, never a stale one.
  // While this computer cannot check the member list, the one step that repairs it is all the page shows: the Authority Server's own list of
  // people is unchecked and would stand above the warning as if it were true. null: the gateway has not answered yet.
  const [listRepair, setListRepair] = useState<boolean | null>(null);
  const [confirmAgain, setConfirmAgain] = useState<boolean | null>(null);
  useEffect(() => { setListRepair(null); setConfirmAgain(null); }, [activeTeam?.id]);   // another team: nothing is known yet
  const [membersRound, setMembersRound] = useState(0);
  // Only the newest result of a change of the team's list shows: an add clears the changes' last result, a change clears the adds'.
  const [joinClear, setJoinClear] = useState(0);
  const [changesClear, setChangesClear] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [spUrl, setSpUrl] = useState('');
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // false = the Authority Server answered that this account has no Personal workspace (team only, self-hosted):
  // there is nothing to go back to, so leaving is not offered (its administrator removes the account instead).
  const [hasPersonal, setHasPersonal] = useState<boolean | null>(null);

  // Option B: on a solo account, whether creating a team keeps the mandates (the Authority Server's answer).
  const [growsInPlace, setGrowsInPlace] = useState(false);
  useEffect(() => {
    if (activeTeam) return;
    let live = true;
    spClient.getCreatePreview().then(p => { if (live) setGrowsInPlace(p.growsInPlace === true); }).catch(() => {});
    return () => { live = false; };
  }, [activeTeam?.id]);

  // Fetch SP base URL once so we can build "Manage in your Service Provider" links.
  useEffect(() => {
    fetch('/health').then(r => r.json()).then(data => {
      if (typeof data.spUrl === 'string') setSpUrl(data.spUrl);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    spClient.getGroups()
      .then(groups => { if (live) setHasPersonal(hasPersonalWorkspace(groups)); })
      .catch(() => { /* unknown: keep showing Leave, as before */ });
    return () => { live = false; };
  }, [activeTeam]);

  useEffect(() => {
    if (!activeTeam) { setGroupDetail(null); setInviteCode(null); return; }
    let live = true;   // an older answer that lands after a newer read is dropped
    spClient.getGroupById(activeTeam.id)
      .then(raw => {
        if (!live) return;
        // The admin sees the team's invite code here too (the same value as on the Authority Server's dashboard).
        setInviteCode(teamInviteCodeOf(raw));
        // Only active memberships: a removed or departed colleague is not shown (lib/team-members.ts).
        setGroupDetail(teamMembersOf(raw));
      })
      .catch(() => { if (live) { setGroupDetail(null); setInviteCode(null); } });
    return () => { live = false; };
  }, [activeTeam?.id, membersRound]);

  // Sole admin: cannot leave until admin is transferred (or team is deleted)
  // on the SP dashboard. We keep this gate in the gateway so users who land
  // here directly aren't allowed into a flow that will 409 server-side.
  const adminMembers = groupDetail?.members.filter(m => m.isAdmin) ?? [];
  const isSoleAdmin =
    activeTeam?.isAdmin === true &&
    adminMembers.length <= 1 &&
    adminMembers.some(m => m.id === user?.id);

  const isTeamAdmin = activeTeam?.isAdmin === true;

  const teamName = activeTeam?.name ?? '';
  const confirmReady = confirmText.trim() === teamName && !loading;

  const handleLeave = async () => {
    if (!activeTeam || !confirmReady) return;
    setLoading(true);
    setError('');
    try {
      // A team with a signed member list is left with the person's own signed leave; one without keeps the Authority Server's own leave.
      let signed = false;
      if (deviceChain) {
        const r = await spClient.signedLeave(activeTeam.id);
        if (r.ok) signed = true;
        else if (r.code !== 'no_list') { setError(joinErrorText(r.code)); return; }
      }
      if (!signed) await spClient.leaveTeam(activeTeam.id);
      await refreshGroups();
      setSuccessMsg('You have left the team.');
      setGroupDetail(null);
      setConfirmText('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to leave team');
    } finally {
      setLoading(false);
    }
  };

  // Build SP dashboard URLs. We point at the SP's existing /dashboard/groups
  // surface; the SP owns team CRUD now.
  const manageHref = activeTeam && spUrl ? `${spUrl}/dashboard/groups/${activeTeam.id}` : undefined;
  const browseTeamsHref = spUrl ? `${spUrl}/dashboard/groups` : undefined;

  const memberCount = groupDetail?.members?.length ?? 0;
  const showPeople = !deviceChain || (isTeamAdmin ? listRepair : confirmAgain) === false;

  const copyInvite = async () => {
    if (!inviteCode) return;
    try {
      await navigator.clipboard.writeText(inviteCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* the code stays on screen to copy by hand */ }
  };

  return (
    <div className="su-page">
      <div className="page-header">
        <h1 className="page-title">Team</h1>
        <p className="page-subtitle">
          Your current team context. Team management lives in your Authority Server dashboard.
        </p>
      </div>

      {error && <div className="error-message">{error}</div>}
      {successMsg && <div className="alert alert-success">{successMsg}</div>}

      {activeTeam ? (
        <article className="ob-card su-card" ref={accordion}>
          <ObTypeLine
            tag="TEAM"
            parts={[
              <span className="ob-st">Active</span>,
              ...(showPeople ? [`${memberCount} ${memberCount === 1 ? 'member' : 'members'}`] : []),
            ]}
          />
          <h2 className="ob-title is-h3">{activeTeam.name}</h2>

          {showPeople && memberCount > 0 && (
            <TileList title="Members">
              {groupDetail?.members.map(member => (
                <TileRow key={member.id} mark={member.name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()}
                  name={member.name} detail={member.email} tag={member.role} strongTag={member.isAdmin} />
              ))}
            </TileList>
          )}

          {showPeople && inviteCode && isTeamAdmin && (
            <div className="ob-part su-invite" data-testid="team-invite-code">
              <h3 className="ob-title">{TEAM_INVITE.label}</h3>
              {/* The code and its Copy button on one line, centred on each other (owner re-walk 2026-12-28). */}
              <div className="su-row su-invite-row">
                <code className="mono" data-testid="team-invite-chip">{inviteCode}</code>
                <div className="ob-btns">
                  <button type="button" className="ob-btn" onClick={() => void copyInvite()} data-testid="team-invite-copy">{copied ? TEAM_INVITE.copied : TEAM_INVITE.copy}</button>
                </div>
              </div>
              <p className="ob-one">{TEAM_INVITE.hint}</p>
            </div>
          )}

          {/* Option B: mandates signed before the team grew from a Personal workspace, or before this admin took over. */}
          {showPeople && <EarlierRulesNotice teamId={activeTeam.id} />}

          {/* The team's member list (device keys): one block with one spacing rhythm (`.su-team`, design-system.css). */}
          {deviceChain && (
            <div className="su-team" data-testid="team-list-steps">
              {/* DEC-73: the admin of a team with device keys compares identity codes with each person who asks to join, then adds them with Touch ID. */}
              {/* While this computer cannot check the list, only its repair shows: every other step needs a checked list. */}
              {activeTeam.isAdmin === true && listRepair !== true && (
                <JoinRequestsHost teamId={activeTeam.id} teamName={activeTeam.name} clearResults={joinClear} onAdded={() => { void refreshGroups(); setMembersRound(n => n + 1); setChangesClear(n => n + 1); }} />
              )}

              {/* Team approval S1: a member the admin's member list does not name yet compares codes with the admin and is added. */}
              {activeTeam.isAdmin !== true && (
                <ListMemberHost onAgain={setConfirmAgain} teamId={activeTeam.id} teamName={activeTeam.name} adminName={adminMembers[0]?.name ?? null} />
              )}

              {/* DEC-73 step 5: someone left, a new identity, a signer device gone, a hand-over. Every touch builds on the list this gateway verified. */}
              <TeamChangesHost onRepair={setListRepair} teamId={activeTeam.id} teamName={activeTeam.name} clearResults={changesClear} onChanged={() => { void refreshGroups(); setMembersRound(n => n + 1); setJoinClear(n => n + 1); }} />
            </div>
          )}

          {offerLeave(hasPersonal) && (
          <ObFold
            title="Leave team"
            summary={isSoleAdmin ? 'you are the only admin' : 'revokes your mandates in this team'}
          >
            <p>Leaving will:</p>
            <ul className="su-list">
              <li>Revoke all mandates you created in this team's context</li>
              <li>Reject any pending action proposals you authored</li>
              <li>Disable your membership — rejoining requires admin reactivation</li>
            </ul>
            <p className="ob-lbl ob-gap">Your personal mandates are not affected.</p>
            {isSoleAdmin ? (
              <p className="ob-lbl">
                You are the only admin. Transfer admin to another member in your Authority Server
                dashboard before leaving.
              </p>
            ) : (
              <>
                <div className="form-group">
                  <label htmlFor="leave-confirm-input" className="form-label">
                    Type <code>{teamName}</code> to confirm
                  </label>
                  <input
                    id="leave-confirm-input"
                    data-testid="leave-confirm-input"
                    className="form-input"
                    type="text"
                    value={confirmText}
                    onChange={e => setConfirmText(e.target.value)}
                    placeholder={teamName}
                    disabled={loading}
                  />
                </div>
                <div className="ob-btns is-inline is-tight">
                  <button className="ob-btn" data-testid="leave-team-button" onClick={handleLeave} disabled={!confirmReady}>
                    {loading ? 'Leaving...' : 'Leave team'}
                  </button>
                </div>
              </>
            )}
          </ObFold>
          )}

          {manageHref && (
            <div className="ob-btns">
              <a className="ob-btn is-wrap" data-testid="team-manage" href={manageHref} target="_blank" rel="noopener noreferrer">
                Manage this team in your Authority Server&nbsp;&#8599;
              </a>
            </div>
          )}
        </article>
      ) : groupsView(activeTeam, hasPersonal) === 'team-only-no-team' ? (
        // A team-only Authority Server (self-hosted) and an account in no team: its administrator removed it. There is
        // no Personal workspace and no team to join or create here.
        <article className="ob-card su-card" data-testid="team-only-no-team">
          <p className="ob-one">{TEAM_ONLY_NO_TEAM}</p>
        </article>
      ) : (
        <article className="ob-card su-card">
          <ObTypeLine tag="TEAM" parts={[<span className="ob-st">Personal</span>]} />
          <h2 className="ob-title is-h3">You are working solo.</h2>
          <p className="ob-one" data-testid="solo-text">
            {growsInPlace ? GROW_TEXT.soloText : <>
            Every mandate you create here is in your personal context. An account is Personal or in
            one team — joining or creating a team moves it.
            </>}
          </p>
          <div className="ob-btns">
            <button className="ob-btn is-solid" onClick={() => navigate('/onboarding')}>
              Join or create a team
            </button>
            {browseTeamsHref && (
              <a className="ob-btn" href={browseTeamsHref} target="_blank" rel="noopener noreferrer">
                Manage teams in your Authority Server &#8599;
              </a>
            )}
          </div>
        </article>
      )}
    </div>
  );
}
