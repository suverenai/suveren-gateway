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
