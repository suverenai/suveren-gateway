// @vitest-environment jsdom
/**
 * The owner's walk of the 0.58.0 candidate (2026-12-28, temp/release-0.58.0/walkthrough-findings-2026-12-28.md):
 *  - finding 1: the box before the member list exists has a new heading and text (approved 2026-12-28, exact text); the Team page's
 *    member-list steps take the card's full width and one spacing rhythm (`.su-team` / `.tm-stack`, design-system.css);
 *  - finding 2: one instruction for reading the identity code, on the admin's side and the member's side, every variant;
 *  - finding 6: the answer to a removal shows directly under the "Remove a colleague" box, not at the end of the panel.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setHelperPlatform, resetHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { JoinCompare, S13, type AdminJoinApi, type JoinState, type TeamChangesApi, type TeamChangesView } from '@suveren/approval-card/mandate-screens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const modes = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('../../lib/use-check-modes', () => ({ useCheckModes: () => modes.value }));
vi.mock('../../lib/sp-client', () => ({ spClient: { adminJoin: {}, memberJoin: {}, teamChanges: {} } }));

import { JoinRequestsHost } from './JoinHosts';
import { TeamChangesHost } from './TeamChangesHost';

beforeEach(() => { modes.value = undefined; });
afterEach(cleanup);

const HEADING = "Your team's member list";
const INTRO = "Only colleagues on this list can approve for any AI in your team. You sign it as admin, and every member's gateway checks it. Start it with only you on it, then add each colleague after you compare identity codes.";
const READ = (name: string) => `Read it to ${name} in person or by phone. Never send it by email or chat, and never take it from your AI.`;
const OLD = ['Let colleagues approve for your AI', 'has no member list yet', 'Read your identity code to', 'Ask them in person', 'never by email.'];

describe('finding 1: the box before the member list exists (approved 2026-12-28)', () => {
  it('the approved texts, verbatim', () => {
    expect(S13.listStartTitle).toBe(HEADING);
    expect(S13.listStartIntro).toBe(INTRO);
  });

  const noList = (signingDevices: number): AdminJoinApi => ({
    view: async () => ({ ok: true, yourCode: '111 222', list: null, signingDevices, yourName: 'Anna', requests: [], existing: [] }),
  } as unknown as AdminJoinApi);

  for (const [what, devices, testid] of [['one device: add a second first', 1, 'list-need-device'], ['two devices: the sign button', 2, 'list-start']] as const) {
    it(`${what}: the new heading and text; the second-device paragraph stays; full width`, async () => {
      render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={noList(devices)} /></MemoryRouter>);
      const box = await screen.findByTestId(testid);
      expect(box.querySelector('h3')?.textContent).toBe(HEADING);
      expect(box.querySelector('h3 + p')?.textContent).toBe(INTRO);
      if (devices === 1) expect(screen.getByTestId('list-need-device-text').textContent).toBe(S13.listNeedDevice);
      for (const o of OLD) expect(document.body.textContent).not.toContain(o);
      // One spacing rhythm, no narrower box than the rest of the card.
      expect(box.classList.contains('tm-stack')).toBe(true);
      expect(box.getAttribute('style') ?? '').not.toContain('max-width');
      expect(screen.getByTestId('join-requests').getAttribute('style') ?? '').not.toContain('max-width');
    });
  }

  it('the spacing rules exist in the design system', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'styles', 'design-system.css'), 'utf8');
    for (const rule of ['.su-team > * + *', '.tm-stack > * + * { margin-top: var(--space-3); }', '.tm-stack > .card-title + * { margin-top: var(--space-2); }']) expect(css).toContain(rule);
  });
});

describe('finding 2: one instruction for reading the identity code (approved 2026-12-28)', () => {
  it('the approved text, verbatim', () => expect(S13.joinRead('Ben')).toBe(READ('Ben')));

  const facts = { memberName: 'Ben', adminName: 'Anna', teamName: 'Muster GmbH', yourCode: '731422085561094233750001' };
  const noop = () => undefined;
  const states: JoinState[] = [{ phase: 'compare' }, { phase: 'wrong', triesLeft: 2 }, { phase: 'matched' }];
  for (const role of ['admin', 'member'] as const) {
    for (const existing of [false, true]) {
      for (const byPassword of [false, true]) {
        it(`${role}${existing ? ', already in the team' : ', asked to join'}${byPassword ? ', unlock password' : ''}: under "Your identity code", naming the other person`, () => {
          for (const state of states) {
            const html = renderToStaticMarkup(
              <JoinCompare role={role} byPassword={byPassword} facts={{ ...facts, ...(existing ? { existing: true } : {}), anchor: 'ok' }} state={state} typed="" onType={noop} onCheck={noop} onSign={noop} />,
            );
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const read = doc.querySelector('[data-testid="join-read"]');
            expect(read?.textContent).toBe(READ(role === 'admin' ? 'Ben' : 'Anna'));
            // It sits right after the own code (label "Your identity code", then the code).
            expect(read?.previousElementSibling?.textContent).toContain(S13.joinYourCode);
            for (const o of OLD) expect(doc.body.textContent).not.toContain(o);
          }
        });
      }
    }
  }
});

describe('finding 6: the answer to a removal shows under the "Remove a colleague" box', () => {
  const view = (candidates: Array<{ did: string; name: string }>): TeamChangesView => ({ role: 'admin', version: 2, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates });
  function api(removeOk: boolean): TeamChangesApi {
    let removed = false;
    return {
      view: async () => ({ ok: true, changes: view(removed ? [{ did: 'did:key:cora', name: 'Cora' }] : [{ did: 'did:key:ben', name: 'Ben' }, { did: 'did:key:cora', name: 'Cora' }]) }),
      remove: async () => { if (!removeOk) return { ok: false, code: 'not_a_member' }; removed = true; return { ok: true, version: 3 }; },
    } as unknown as TeamChangesApi;
  }

  for (const ok of [true, false]) {
    it(ok ? 'removed: "Ben is removed. …" directly under the box, above the hand-over box and "Nothing to change."' : 'refused: the refusal sits there too', async () => {
      render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={api(ok)} />);
      fireEvent.change(await screen.findByTestId('changes-remove-choose'), { target: { value: 'did:key:ben' } });
      fireEvent.click(screen.getByTestId('changes-remove-member-button'));
      const result = await screen.findByTestId('changes-result');
      expect(result.textContent).toBe(ok ? 'Ben is removed. Your members no longer trust them.' : S13.changesErrNotMember);
      expect(result.previousElementSibling?.getAttribute('data-testid')).toBe('changes-remove-member');
      expect(result.nextElementSibling?.getAttribute('data-testid')).toBe('changes-handover');
      await waitFor(() => expect(screen.getByTestId('changes-none').textContent).toBe(S13.changesNone));
    });
  }

  it('a removal from an offer box (someone who left) keeps its result at the end, not under the "Remove a colleague" box', async () => {
    let done = false;
    const v = (): TeamChangesView => ({ role: 'admin', version: 2, yourCode: '1', replace: [], resign: false, handover: null, candidates: [{ did: 'did:key:cora', name: 'Cora' }], remove: done ? [] : [{ did: 'did:key:dan', name: 'Dan', reason: 'left' }] });
    const a = { view: async () => ({ ok: true, changes: v() }), remove: async () => { done = true; return { ok: true, version: 3 }; } } as unknown as TeamChangesApi;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={a} />);
    fireEvent.click(await screen.findByTestId('changes-remove-button'));
    const result = await screen.findByTestId('changes-result');
    expect(result.textContent).toBe('Dan is removed. Your members no longer trust them.');
    expect(result.previousElementSibling?.getAttribute('data-testid')).toBe('changes-none');
  });

  it('the result of another step (a hand-over withdrawn) stays at the end', async () => {
    const h: TeamChangesView = { role: 'admin', version: 2, yourCode: '1', remove: [], replace: [], resign: false, candidates: [{ did: 'did:key:ben', name: 'Ben' }], handover: { stage: 'named', newAdminDid: 'did:key:ben', newAdminName: 'Ben' } as never };
    const a = { view: async () => ({ ok: true, changes: h }), handoverWithdraw: async () => ({ ok: true }) } as unknown as TeamChangesApi;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={a} />);
    fireEvent.click(await screen.findByTestId('changes-handover-withdraw'));
    const result = await screen.findByTestId('changes-result');
    expect(result.previousElementSibling?.getAttribute('data-testid')).toBe('changes-handover');
  });
});

describe('the buttons on a computer that signs with the unlock password (approved 2026-12-28)', () => {
  it('the approved texts, verbatim', () => {
    expect(S13.changesNewIdentityPasswordButton('Ben')).toBe("Confirm Ben's new identity with your unlock password");
    expect(S13.changesResignPasswordButton).toBe('Sign the list again with your unlock password');
    expect(S13.changesHandoverSignOldPassword).toBe('Hand over with your unlock password');
    expect(S13.changesHandoverBuildPassword).toBe('Take over with your unlock password');
    expect(S13.joinMemberTrustPassword('Anna')).toBe('Trust Anna with your unlock password');
    expect(S13.changesRemoveNonePasswordButton).toBe('Remove a colleague with your unlock password');
    expect(S13.changesRemoveNoneButton).toBe('Remove a colleague with Touch ID');
    // The Touch ID labels stay.
    expect(S13.changesNewIdentityButton('Ben')).toBe("Confirm Ben's new identity with Touch ID");
    expect(S13.changesResignButton).toBe('Sign the list again with Touch ID');
    expect(S13.changesHandoverSignOld).toBe('Hand over with Touch ID');
    expect(S13.changesHandoverBuild).toBe('Take over with Touch ID');
    expect(S13.joinMemberTrust('Anna')).toBe('Trust Anna with Touch ID');
  });

  const passwordMode = { checkWith: 'password', presenceForPassword: false };
  const admin = (over: Partial<Extract<TeamChangesView, { role: 'admin' }>>): TeamChangesView => ({ role: 'admin', version: 2, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates: [], ...over });
  const label = async (view: TeamChangesView, testid: string, password: boolean) => {
    modes.value = password ? passwordMode : undefined;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={{ view: async () => ({ ok: true, changes: view }) } as unknown as TeamChangesApi} />);
    const t = (await screen.findByTestId(testid)).textContent;
    cleanup();
    return t;
  };

  it('remove, no colleague chosen: "Remove a colleague with …"; chosen: unchanged', async () => {
    const v = admin({ candidates: [{ did: 'did:key:ben', name: 'Ben' }] });
    expect(await label(v, 'changes-remove-member-button', true)).toBe('Remove a colleague with your unlock password');
    expect(await label(v, 'changes-remove-member-button', false)).toBe('Remove a colleague with Touch ID');
    modes.value = passwordMode;
    render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={{ view: async () => ({ ok: true, changes: v }) } as unknown as TeamChangesApi} />);
    fireEvent.change(await screen.findByTestId('changes-remove-choose'), { target: { value: 'did:key:ben' } });
    expect(screen.getByTestId('changes-remove-member-button').textContent).toBe('Remove "Ben" with your unlock password');
  });

  it('re-sign, hand over, take over, new identity: the password words on the password path, Touch ID otherwise', async () => {
    expect(await label(admin({ resign: true }), 'changes-resign-button', true)).toBe('Sign the list again with your unlock password');
    expect(await label(admin({ resign: true }), 'changes-resign-button', false)).toBe('Sign the list again with Touch ID');
    const signed = admin({ candidates: [{ did: 'did:key:ben', name: 'Ben' }], handover: { stage: 'signed', newAdminDid: 'did:key:ben', newAdminName: 'Ben' } as never });
    expect(await label(signed, 'changes-handover-sign', true)).toBe('Hand over with your unlock password');
    expect(await label(signed, 'changes-handover-sign', false)).toBe('Hand over with Touch ID');
    const member: TeamChangesView = { role: 'member', adminChanged: false, adminGone: false, handover: { stage: 'named' } as never };
    expect(await label(member, 'changes-handover-build', true)).toBe('Take over with your unlock password');
    expect(await label(member, 'changes-handover-build', false)).toBe('Take over with Touch ID');
    const replace = admin({ replace: [{ userId: 'u-ben', name: 'Ben', oldDid: 'did:key:old', newDid: 'did:key:new', compared: true, anchor: 'ok' } as never] });
    expect(await label(replace, 'changes-replace-sign', true)).toBe("Confirm Ben's new identity with your unlock password");
    expect(await label(replace, 'changes-replace-sign', false)).toBe("Confirm Ben's new identity with Touch ID");
  });

  it('the member trusts the admin: the password words on the password path', () => {
    const facts = { memberName: 'Ben', adminName: 'Anna', teamName: 'Muster GmbH', yourCode: '1' };
    const html = (byPassword: boolean) => renderToStaticMarkup(<JoinCompare role="member" byPassword={byPassword} facts={facts} state={{ phase: 'matched' }} typed="" onType={() => undefined} onCheck={() => undefined} onSign={() => undefined} />);
    expect(html(true)).toContain('Trust Anna with your unlock password');
    expect(html(false)).toContain('Trust Anna with Touch ID');
  });

  it('a Windows gateway with Windows Hello on: the Windows Hello labels, never Touch ID or the password words', async () => {
    setHelperPlatform('windows');
    try {
      const hello = { checkWith: 'password', presenceForPassword: true };
      const show = async (view: TeamChangesView, testid: string) => {
        modes.value = hello;
        render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={{ view: async () => ({ ok: true, changes: view }) } as unknown as TeamChangesApi} />);
        const t = (await screen.findByTestId(testid)).textContent;
        cleanup();
        return t;
      };
      expect(await show(admin({ candidates: [{ did: 'did:key:ben', name: 'Ben' }] }), 'changes-remove-member-button')).toBe('Remove a colleague with Windows Hello');
      expect(await show(admin({ resign: true }), 'changes-resign-button')).toBe('Sign the list again with Windows Hello');
    } finally { resetHelperPlatform(); }
  });
});

describe('the colleague waiting for the admin keeps the identity code on screen (Touch ID kit, 2026-12-28)', () => {
  it('after "Trust Anna": "Waiting for Anna to confirm.", then "Your identity code", the code and the reading line (the done state shows only its result: "results" in mandate-screens.test.tsx)', async () => {
    const { JoinMemberHost } = await import('./JoinHosts');
    let anchored = false;
    const api = {
      view: async () => ({ ok: true, yourCode: '731422085561094233750001', anchored, compared: true, triesLeft: 3 }),
      check: async () => ({ ok: true, match: true, triesLeft: 3 }),
      anchor: async () => { anchored = true; return { ok: true }; },
    };
    render(<JoinMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" memberName="Ben" existing api={api as never} onLocked={() => undefined} />);
    fireEvent.click(await screen.findByTestId('join-sign'));
    const waiting = await screen.findByTestId('join-waiting');
    expect(screen.getByTestId('join-result').textContent).toBe('Waiting for Anna to confirm.');
    expect(waiting.textContent).toContain('Your identity code');
    expect(screen.getByTestId('join-code-own').textContent).toBe('7314 2208 5561 0942 3375 0001');
    expect(screen.getByTestId('join-read').textContent).toBe('Read it to Anna in person or by phone. Never send it by email or chat, and never take it from your AI.');
    // A reload in the waiting state shows the same.
    cleanup();
    render(<JoinMemberHost teamId="t" teamName="Muster GmbH" adminName="Anna" memberName="Ben" existing api={api as never} onLocked={() => undefined} />);
    expect((await screen.findByTestId('join-code-own')).textContent).toBe('7314 2208 5561 0942 3375 0001');
  });
});


describe('only the newest result of a change of the team list shows (Touch ID kit, 2026-12-28)', () => {
  const existingRow = (userId: string, name: string) => ({ userId, memberName: name, hasDid: true, triesLeft: 3, compared: true, anchor: 'ok' as const });
  function adminJoin() {
    const added: string[] = [];
    return {
      view: async () => ({ ok: true, yourCode: '1', list: { version: 1 + added.length }, signingDevices: 2, yourName: 'Anna', requests: [],
        existing: [existingRow('u-ben', 'Ben'), existingRow('u-cora', 'Cora')].filter(r => !added.includes(r.userId)) }),
      check: async () => ({ ok: true, match: true, triesLeft: 3 }),
      add: async (_t: string, userId: string) => { added.push(userId); return { ok: true, version: 2 }; },
    } as unknown as AdminJoinApi;
  }
  const BEN_ON = 'Ben is on the member list now and can approve for your AI.';

  it('an add shows under "Colleagues not on the list yet", where the row was; a later add replaces it; a change elsewhere clears it', async () => {
    const api = adminJoin();
    const { rerender } = render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} clearResults={0} /></MemoryRouter>);
    // Both colleagues compared codes already: their compare boxes are open, each with its Add button.
    const signFor = async (name: string) => (await screen.findAllByTestId('join-compare')).find(c => c.textContent?.includes(name))!.querySelector('[data-testid="join-sign"]')!;
    fireEvent.click(await signFor('Ben'));
    await waitFor(() => expect(screen.getAllByTestId('join-result').map(e => e.textContent)).toEqual([BEN_ON]));
    // Not right under "Requests to join": after the colleague rows.
    const result = screen.getByTestId('join-result');
    expect(screen.getByTestId('list-existing-title').compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Cora added next: only her result.
    fireEvent.click(await signFor('Cora'));
    await waitFor(() => expect(screen.getAllByTestId('join-result').map(e => e.textContent)).toEqual(['Cora is on the member list now and can approve for your AI.']));
    // A change elsewhere (Ben removed): the add result is old and goes.
    rerender(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} clearResults={1} /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByTestId('join-result')).toBeNull());
  });

  it('a list just started: "The member list is started…" goes with the next change', async () => {
    let started = false;
    const api = {
      view: async () => ({ ok: true, yourCode: '1', list: started ? { version: 1 } : null, signingDevices: 2, yourName: 'Anna', requests: [], existing: [] }),
      start: async () => { started = true; return { ok: true, version: 1 }; },
    } as unknown as AdminJoinApi;
    const { rerender } = render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} clearResults={0} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('list-start-sign'));
    expect((await screen.findByTestId('list-start-result')).textContent).toBe(S13.listStartDone);
    rerender(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} clearResults={1} /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByTestId('list-start-result')).toBeNull());
  });

  it('a removal result goes when a colleague is added afterwards', async () => {
    const view: TeamChangesView = { role: 'admin', version: 2, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates: [{ did: 'did:key:ben', name: 'Ben' }] };
    const api = { view: async () => ({ ok: true, changes: view }), remove: async () => ({ ok: true, version: 3 }) } as unknown as TeamChangesApi;
    const { rerender } = render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={api} clearResults={0} />);
    fireEvent.change(await screen.findByTestId('changes-remove-choose'), { target: { value: 'did:key:ben' } });
    fireEvent.click(screen.getByTestId('changes-remove-member-button'));
    expect((await screen.findByTestId('changes-result')).textContent).toBe('Ben is removed. Your members no longer trust them.');
    rerender(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={api} clearResults={1} />);
    await waitFor(() => expect(screen.queryByTestId('changes-result')).toBeNull());
  });

  it('the Team page wires the two: an add clears the changes\' result, a change clears the adds\' results', () => {
    const page = readFileSync(join(import.meta.dirname, '..', '..', 'pages', 'GroupsPage.tsx'), 'utf8');
    expect(page).toContain('clearResults={joinClear} onAdded={() => { void refreshGroups(); setMembersRound(n => n + 1); setChangesClear(n => n + 1); }}');
    expect(page).toContain('clearResults={changesClear} onChanged={() => { void refreshGroups(); setMembersRound(n => n + 1); setJoinClear(n => n + 1); }}');
  });

  it('the last colleague added: the result still sits under "Colleagues not on the list yet", not under "Requests to join"', async () => {
    const added: string[] = [];
    const api = {
      view: async () => ({ ok: true, yourCode: '1', list: { version: 1 }, signingDevices: 2, yourName: 'Anna', requests: [], existing: [existingRow('u-ben', 'Ben')].filter(r => !added.includes(r.userId)) }),
      add: async (_t: string, u: string) => { added.push(u); return { ok: true, version: 2 }; },
    } as unknown as AdminJoinApi;
    render(<MemoryRouter><JoinRequestsHost teamId="t" teamName="Muster GmbH" api={api} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('join-sign'));
    await waitFor(() => expect(screen.queryByTestId('join-compare')).toBeNull());
    const result = screen.getByTestId('join-result');
    expect(result.textContent).toBe(BEN_ON);
    expect(screen.getByTestId('list-existing-title').compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
