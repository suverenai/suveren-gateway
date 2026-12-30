// @vitest-environment jsdom
/**
 * The owner's walk of 2026-12-30 (Touch ID kit, Ben's page): after Anna added Ben, Ben's Team page showed the "Compare identity codes"
 * card again for a few seconds, then "You are on the member list of Muster GmbH.". Cause: the member's host asked the gateway's member
 * view again on every render of the page (a new `onLocked` function each time), and once the admin has used the anchor the view
 * answers `anchored: false` (with the match still standing), so the host went back to the compare step until the list answer caught up.
 * The page shows the gateway's answers only: nothing before the first answer, and one read of the member view per mount.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import type { MemberJoinApi } from '@suveren/approval-card/mandate-screens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../lib/use-check-modes', () => ({ useCheckModes: () => undefined }));
const sp = vi.hoisted(() => ({ memberJoin: {} as Record<string, unknown> }));
vi.mock('../../lib/sp-client', () => ({ spClient: { adminJoin: {}, memberJoin: sp.memberJoin, teamChanges: {} } }));

import { ListMemberHost } from './JoinHosts';
import { TeamChangesHost } from './TeamChangesHost';
import type { TeamChangesApi } from '@suveren/approval-card/mandate-screens';

beforeEach(() => { vi.useRealTimers(); });
afterEach(cleanup);

const CODE = '731422085561094233750001';

/** The gateway's member view, as a test controls it: each answer waits until the test releases it, or answers at once. */
function memberApi(start: { list: 'none' | 'listed' | 'unlisted'; anchored: boolean; compared: boolean }) {
  const state = { ...start };
  let hold: Array<() => void> | null = null;
  const views: number[] = [];
  const api = {
    view: async () => {
      views.push(Date.now());
      if (hold) await new Promise<void>(r => hold!.push(r));
      return { ok: true, yourCode: CODE, triesLeft: 3, ...state };
    },
    check: async () => ({ ok: true, match: true }),
    anchor: async () => ({ ok: true }),
  } as unknown as MemberJoinApi;
  return {
    api, state, views,
    holdAnswers: () => { hold = []; },
    release: async () => { const h = hold ?? []; hold = null; await act(async () => { h.forEach(r => r()); await Promise.resolve(); }); },
  };
}

describe('the member column on the Team page shows nothing before the first answer', () => {
  it('a colleague on the list: no compare card before the answer, none after it', async () => {
    const g = memberApi({ list: 'listed', anchored: false, compared: false });
    g.holdAnswers();
    render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    expect(screen.queryByTestId('join-compare')).toBeNull();
    expect(screen.queryByTestId('list-member')).toBeNull();
    await g.release();
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(screen.queryByTestId('join-compare')).toBeNull();
    expect(screen.queryByTestId('list-member')).toBeNull();
  });

  it('a colleague not on the list yet: nothing before the answer, then the compare card', async () => {
    const g = memberApi({ list: 'unlisted', anchored: false, compared: false });
    g.holdAnswers();
    render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    expect(screen.queryByTestId('join-compare')).toBeNull();
    await g.release();
    // The list answer mounts the member host, which asks the member view (answered at once now).
    expect(await screen.findByTestId('join-compare')).toBeTruthy();
    expect(screen.getByTestId('join-typed')).toBeTruthy();
  });
});

describe('the waiting colleague does not get the compare card back when the page renders again', () => {
  it('after the admin added the person (anchor spent, the list answer not caught up yet), a new render of the page keeps the waiting step', async () => {
    const g = memberApi({ list: 'unlisted', anchored: true, compared: true });
    const { rerender } = render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    expect(await screen.findByTestId('join-waiting')).toBeTruthy();
    const asked = g.views.length;
    // Anna adds Ben: the anchor is used up (`anchored` false), Ben's match still stands; this gateway's list answer still says
    // "unlisted" for a moment. The page renders again (the Team page re-reads the team when the window comes back, for example).
    g.state.anchored = false;
    rerender(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(screen.queryByTestId('join-compare')).toBeNull();
    expect(screen.getByTestId('join-waiting')).toBeTruthy();
    // One read of the member view per mount: a render of the page does not ask again.
    expect(g.views.length).toBe(asked);
  });
});

describe('a fresh mount after the admin used the anchor never offers the touch again', () => {
  // The member view's answers as GET /api/team-join/member/:team gives them after the fix (team-integration.test.ts, team-join.test.ts).
  it('Team page, the list caught up: no compare card, no Touch ID button', async () => {
    const g = memberApi({ list: 'listed', anchored: false, compared: false });
    render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(screen.queryByTestId('join-compare')).toBeNull();
    expect(screen.queryByTestId('join-sign')).toBeNull();
  });

  it('Team page, the list truly does not name the person (taken off it): the compare step from the start, no Touch ID button', async () => {
    const g = memberApi({ list: 'unlisted', anchored: false, compared: false });
    render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" api={g.api} />);
    expect(await screen.findByTestId('join-typed')).toBeTruthy();
    expect(screen.queryByTestId('join-sign')).toBeNull();
  });

  it('the new-admin step of TeamChangesHost (same host): a spent anchor shows the compare step, no Touch ID button', async () => {
    const g = memberApi({ list: 'unlisted', anchored: false, compared: false });
    Object.assign(sp.memberJoin, g.api);
    const changes = { view: async () => ({ ok: true, changes: { role: 'member', adminChanged: true, adminGone: false, handover: null } }) } as unknown as TeamChangesApi;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={changes} />);
    expect(await screen.findByTestId('join-typed')).toBeTruthy();
    expect(screen.queryByTestId('join-sign')).toBeNull();
  });
});
