// @vitest-environment jsdom
/** The repair of a team list on the page: what is shown, what is sent back (exactly what was shown), and the list code on every Team page. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { S13, type RepairChangesView, type TeamChangesApi, type TeamChangesView } from '@suveren/approval-card/mandate-screens';
import { TeamChangesHost } from './TeamChangesHost';
import { ListMemberHost } from './JoinHosts';

vi.mock('../../lib/use-check-modes', () => ({ useCheckModes: () => ({ checkWith: 'touch' }) }));
afterEach(cleanup);

const repair = (o: Partial<RepairChangesView> = {}): RepairChangesView => ({
  role: 'repair', version: 3, hash: 'sha256:aa', codeNeeded: true, compared: false, triesLeft: 3,
  members: [{ did: 'did:key:me', name: 'Nora', since: 1_790_000_000, you: true }, { did: 'did:key:rita', name: 'Rita', since: 1_792_000_000, you: false }],
  off: [{ did: 'did:key:dan', name: 'Dan', reason: 'left' }], ...o,
});
const SHOWN = { version: 3, hash: 'sha256:aa', off: ['did:key:dan'] };

function host(view: () => TeamChangesView, rest: Partial<TeamChangesApi> = {}, onRepair?: (on: boolean) => void) {
  const api = { view: async () => ({ ok: true, changes: view() }), ...rest } as unknown as TeamChangesApi;
  render(<TeamChangesHost teamId="t" teamName="Muster GmbH" api={api} onRepair={onRepair} />);
}

describe('the admin checks the list and signs it again', () => {
  it('names with dates, who is taken off, and no way to sign before the code matched', async () => {
    const on = vi.fn();
    host(() => repair(), {}, on);
    await screen.findByTestId('list-repair');
    expect(screen.getAllByTestId('repair-member').map(x => x.textContent)).toEqual([expect.stringMatching(/^Nora \(you\)On the list since /), expect.stringMatching(/^RitaOn the list since /)]);
    expect(screen.getByTestId('repair-off').textContent).toBe(S13.repairLeft('Dan'));
    expect(screen.queryByTestId('repair-sign')).toBeNull();
    expect(screen.queryByTestId('repair-wrong-name')).toBeNull();
    expect((screen.getByTestId('repair-no-code') as HTMLDetailsElement).open).toBe(false);
    expect(on).toHaveBeenLastCalledWith(true);
  });

  it('the typed code goes with what was shown; after the match one press signs exactly that', async () => {
    let compared = false; let done = false;
    const check = vi.fn(async () => { compared = true; return { ok: true as const, match: true as const }; });
    const sign = vi.fn(async () => { done = true; return { ok: true as const, version: 4 }; });
    host(() => (done ? { role: 'admin', version: 4, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates: [], listCode: '1111 2222' } : repair({ compared })), { repairCheck: check as never, repair: sign as never });
    fireEvent.change(await screen.findByTestId('repair-typed'), { target: { value: '1234' } });
    fireEvent.click(screen.getByTestId('repair-check'));
    await screen.findByTestId('repair-sign');
    expect(screen.getByTestId('repair-wrong-name').textContent).toBe(S13.repairWrongName);
    fireEvent.click(screen.getByTestId('repair-sign'));
    expect((await screen.findByTestId('changes-result')).textContent).toBe(S13.changesResignDone);
    expect(check).toHaveBeenCalledWith('t', SHOWN, '1234');
    expect(sign.mock.calls[0].slice(0, 2)).toEqual(['t', SHOWN]);
    expect(screen.getByTestId('list-code-digits').textContent).toBe('1111 2222');
  });

  it('a wrong code says so; after three there is no field and no button', async () => {
    let left = 3;
    host(() => repair({ triesLeft: left }), { repairCheck: (async () => ({ ok: true, match: false, triesLeft: --left })) as never });
    for (let i = 0; i < 3; i++) {
      fireEvent.change(await screen.findByTestId('repair-typed'), { target: { value: '9' } });
      fireEvent.click(screen.getByTestId('repair-check'));
      if (i < 2) await waitFor(() => expect(screen.getByTestId('repair-wrong').textContent).toContain(S13.joinTriesLeft(2 - i)));
      expect(document.body.textContent).not.toContain('Sign first');
    }
    expect((await screen.findByTestId('repair-closed')).textContent).toBe(S13.repairClosed);
    expect(screen.queryByTestId('repair-typed')).toBeNull();
    expect(screen.queryByTestId('repair-sign')).toBeNull();
  });

  it('the list changed since: the person is told to look again', async () => {
    let now = repair();
    host(() => now, { repairCheck: (async () => { now = repair({ hash: 'sha256:bb' }); return { ok: false, code: 'list_changed' }; }) as never });
    fireEvent.change(await screen.findByTestId('repair-typed'), { target: { value: '9' } });
    fireEvent.click(screen.getByTestId('repair-check'));
    expect((await screen.findByTestId('repair-error')).textContent).toBe(S13.repairErrChanged);
    expect((screen.getByTestId('repair-typed') as HTMLInputElement).value).toBe('');
  });

  it('alone in the team: no code is asked', async () => {
    host(() => repair({ codeNeeded: false, off: [], members: [repair().members[0]] }));
    expect(await screen.findByTestId('repair-sign')).toBeTruthy();
    expect(screen.getByTestId('repair-alone').textContent).toBe(S13.repairAlone);
    expect(screen.queryByTestId('repair-typed')).toBeNull();
  });
});

describe('the member', () => {
  it('sees the list code, and nothing when this computer has not verified the list', async () => {
    host(() => ({ role: 'member', adminChanged: false, adminGone: false, handover: null, listCode: '1234 5678' }));
    expect((await screen.findByTestId('list-code-digits')).textContent).toBe('1234 5678');
    cleanup();
    host(() => ({ role: 'member', adminChanged: false, adminGone: false, handover: null, listCode: null }));
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByTestId('list-code')).toBeNull();
  });

  it('whose trust in the admin was signed by a lost device compares again; afterwards it is done, nobody is waited for', async () => {
    const api = {
      view: async () => ({ ok: true, yourCode: '1', triesLeft: 3, compared: false, anchored: false, list: 'again' }),
      check: async () => ({ ok: true, match: true }), anchor: async () => ({ ok: true }),
    };
    render(<ListMemberHost teamId="t" teamName="Muster GmbH" adminName="Nora" api={api as never} />);
    expect((await screen.findByTestId('join-compare')).textContent).toContain(S13.againIntro('Nora'));
    fireEvent.change(screen.getByTestId('join-typed'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('join-check'));
    fireEvent.click(await screen.findByTestId('join-sign'));
    expect((await screen.findByTestId('join-result')).textContent).toBe(S13.againDone);
  });
});
