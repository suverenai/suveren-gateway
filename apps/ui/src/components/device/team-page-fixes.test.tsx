// @vitest-environment jsdom
/**
 * Three Team-page faults from the 0.58.0 candidate round (temp/release-0.58.0/candidate-report.md):
 *  - finding 2: after adding a colleague who was already in the team, the admin saw the join sentence ("has joined. Your members now
 *    trust them…") instead of "<Name> is on the member list now and can approve for your AI.": the host replaced the row's own card
 *    with its result line, which always used the join sentence;
 *  - W3: on a computer that signs with the unlock password, a password field stood under "Requests to join" with no button of its
 *    own: the team-changes host showed it while its panel had nothing to sign;
 *  - finding 3: the member box listed a removed colleague as "member" (the Authority Server holds the membership as disabled).
 */
import { StrictMode } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { S13, type AdminJoinApi, type JoinRequestView, type TeamChangesApi, type TeamChangesView } from '@suveren/approval-card/mandate-screens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const modes = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('../../lib/use-check-modes', () => ({ useCheckModes: () => modes.value }));
vi.mock('../../lib/sp-client', () => ({ spClient: { adminJoin: {}, memberJoin: {}, teamChanges: {} } }));

import { JoinRequestsHost } from './JoinHosts';
import { TeamChangesHost, changesSign } from './TeamChangesHost';
import { teamMembersOf } from '../../lib/team-members';

beforeEach(() => { modes.value = undefined; });
afterEach(cleanup);

const row = (over: Partial<JoinRequestView>): JoinRequestView => ({ userId: 'u-ben', memberName: 'Ben', hasDid: true, triesLeft: 3, compared: true, anchor: 'ok', ...over });

function adminApi(first: { requests: JoinRequestView[]; existing: JoinRequestView[] }): AdminJoinApi & { added: string[] } {
  let addedOnce = false;
  const added: string[] = [];
  return {
    added,
    view: async () => ({ ok: true, yourCode: '111 222', list: { version: 2 }, signingDevices: 2, yourName: 'Anna', ...(addedOnce ? { requests: [], existing: [] } : first) }),
    start: async () => ({ ok: true, version: 1 }),
    check: async () => ({ ok: true, match: true, triesLeft: 3 }),
    add: async (_t: string, userId: string) => { addedOnce = true; added.push(userId); return { ok: true, version: 3 }; },
  } as unknown as AdminJoinApi & { added: string[] };
}

describe('finding 2: the admin adds a colleague', () => {
  it('a colleague already in the team: "is on the member list now", never "has joined"', async () => {
    const api = adminApi({ requests: [], existing: [row({})] });
    render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('join-sign'));
    await waitFor(() => expect(screen.getByTestId('join-result').textContent).toBe(S13.joinExistingDone('Ben')));
    expect(document.body.textContent).not.toContain(S13.joinAdminDone('Ben'));
    expect(api.added).toEqual(['u-ben']);
  });

  it('a request to join keeps the join sentence', async () => {
    const api = adminApi({ requests: [row({ userId: 'u-dana', memberName: 'Dana' })], existing: [] });
    render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('join-sign'));
    await waitFor(() => expect(screen.getByTestId('join-result').textContent).toBe(S13.joinAdminDone('Dana')));
  });
});

const changesApi = (changes: TeamChangesView): TeamChangesApi => ({ view: async () => ({ ok: true, changes }) } as unknown as TeamChangesApi);
const adminView = (over: Partial<Extract<TeamChangesView, { role: 'admin' }>> = {}): TeamChangesView => ({ role: 'admin', version: 2, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates: [], ...over });

describe('W3: the unlock-password field of the team changes', () => {
  const passwordMode = { checkWith: 'password', presenceForPassword: false };

  it('no list yet (the gateway answers "member" with nothing to do): no password field', async () => {
    modes.value = passwordMode;
    const { container } = render(<TeamChangesHost teamId="t" teamName="Win058 GmbH" api={changesApi({ role: 'member', adminChanged: false, adminGone: false, handover: null })} />);
    await new Promise(r => setTimeout(r, 20));
    expect(container.querySelector('#team-changes-password')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('a colleague to remove: the field is there', async () => {
    modes.value = passwordMode;
    const { container } = render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={changesApi(adminView({ candidates: [{ did: 'did:key:ben', name: 'Ben' }] }))} />);
    await waitFor(() => expect(container.querySelector('#team-changes-password')).not.toBeNull());
  });

  it('which views have a signing step', () => {
    expect(changesSign({ role: 'member', adminChanged: false, adminGone: true, handover: null })).toBe(false);
    expect(changesSign({ role: 'member', adminChanged: false, adminGone: false, handover: { you: 'new_admin', stage: 'named', newAdminName: null } })).toBe(true);
    expect(changesSign({ role: 'member', adminChanged: false, adminGone: false, handover: { you: 'new_admin', stage: 'signed', newAdminName: null } })).toBe(false);
    expect(changesSign(adminView())).toBe(false);
    expect(changesSign(adminView({ handover: { you: 'old_admin', stage: 'named', newAdminName: 'Ben' } }))).toBe(false);
    expect(changesSign(adminView({ handover: { you: 'old_admin', stage: 'signed', newAdminName: 'Ben' } }))).toBe(true);
    expect(changesSign(adminView({ resign: true }))).toBe(true);
    expect(changesSign(adminView({ remove: [{ did: 'd', name: 'Ben', reason: 'left' }] }))).toBe(true);
    expect(changesSign(adminView({ replace: [{ oldDid: 'a', newDid: 'b', name: 'Ben', userId: 'u', triesLeft: 3, compared: false, anchor: 'none' }] }))).toBe(false);
    expect(changesSign(adminView({ replace: [{ oldDid: 'a', newDid: 'b', name: 'Ben', userId: 'u', triesLeft: 3, compared: true, anchor: 'ok' }] }))).toBe(true);
  });
});

describe('finding 3: the member box shows only active memberships', () => {
  it('a removed (disabled) colleague is not listed; a row without status is', () => {
    const d = teamMembersOf({
      group: { id: 'g', name: 'Muster GmbH', createdBy: 'u-anna' },
      isAdmin: true,
      members: [
        { userId: 'u-anna', name: 'Anna', email: 'a@x', status: 'active' },
        { userId: 'u-ben', name: 'Ben', email: 'b@x', status: 'disabled', disabledBy: 'u-anna' },
        { userId: 'u-cora', name: 'Cora', email: 'c@x' },
      ],
    });
    expect(d.members.map(m => [m.name, m.role])).toEqual([['Anna', 'admin'], ['Cora', 'member']]);
  });
});

// Owner, 2026-12-27: on a computer with only the unlock password the add and remove buttons name it (Windows VM, W2).
describe('the add and remove buttons on a computer that signs with the unlock password', () => {
  it('the approved texts, verbatim', () => {
    expect(S13.joinAddPasswordButton('Ben')).toBe('Add "Ben" with your unlock password');
    expect(S13.changesRemovePasswordButton('Ben')).toBe('Remove "Ben" with your unlock password');
  });

  it('add: the password button where the check is the password; Touch ID elsewhere', async () => {
    modes.value = { checkWith: 'password', presenceForPassword: false };
    render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={adminApi({ requests: [], existing: [row({})] })} /></MemoryRouter>);
    expect((await screen.findByTestId('join-sign')).textContent).toBe('Add "Ben" with your unlock password');
    cleanup();
    modes.value = undefined;
    render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={adminApi({ requests: [], existing: [row({})] })} /></MemoryRouter>);
    expect((await screen.findByTestId('join-sign')).textContent).toBe(S13.joinAddButton('Ben'));
  });

  it('remove: the password button where the check is the password; Touch ID elsewhere', async () => {
    const view = adminView({ remove: [{ did: 'did:key:ben', name: 'Ben', reason: 'left' }] });
    modes.value = { checkWith: 'password', presenceForPassword: false };
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={changesApi(view)} />);
    expect((await screen.findByTestId('changes-remove-button')).textContent).toBe('Remove "Ben" with your unlock password');
    cleanup();
    modes.value = undefined;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={changesApi(view)} />);
    expect((await screen.findByTestId('changes-remove-button')).textContent).toBe(S13.changesRemoveButton('Ben'));
  });
});

// The gateway page runs inside <StrictMode> (main.tsx). A development build mounts every component twice: the first unmount must not leave
// the host believing it is gone, or it drops every answer and the Team changes card never appears (e2e team-approval-leaving.spec.ts:416,
// seen when the UI was built by the vitest harness with NODE_ENV=test).
describe('the Team changes card under StrictMode', () => {
  it('shows the gateway answer after the double mount', async () => {
    render(<StrictMode><TeamChangesHost teamId="t" teamName="Muster GmbH" api={changesApi(adminView({ candidates: [{ did: 'did:key:ben', name: 'Ben' }] }))} /></StrictMode>);
    expect(await screen.findByTestId('changes-remove-member')).toBeTruthy();
  });
});
