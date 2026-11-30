/** On a computer that gives with the unlock password, the sentences next to the password field say so; a Touch ID computer is unchanged. */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangeMandate } from './ChangeMandate';
import { JoinCompare } from './JoinCompare';
import { S13 } from './texts';

const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const noop = () => {};
const diff = { rows: [], stays: [], lastsUntil: { before: '2026-01-01', after: '2026-02-01', tag: 'changed' } } as never;
const change = (byPassword?: boolean) => text(renderToStaticMarkup(<ChangeMandate profileName="Sales" diff={diff} team={[]} state={{ phase: 'ready' } as never} onChange={noop} onCancel={noop} byPassword={byPassword} />));
const facts = { memberName: 'Maria', adminName: 'Tom', teamName: 'Acme', yourCode: '123456' };
const join = (role: 'admin' | 'member', phase: 'matched' | 'touch', byPassword?: boolean) =>
  text(renderToStaticMarkup(<JoinCompare role={role} facts={{ ...facts, anchor: 'ok' }} state={{ phase } as never} typed="" onType={noop} onCheck={noop} onSign={noop} byPassword={byPassword} />));

describe('the password variant', () => {
  it('the change card', () => {
    expect(change()).toContain('When you touch, the new mandate starts and the old one ends.');
    expect(change(true)).toContain('When you type your unlock password, the new mandate starts and the old one ends.');
    expect(change(true)).not.toContain('touch');
  });
  it('the join notes and the busy line', () => {
    expect(join('admin', 'matched')).toContain(S13.joinAdminTouchNote('Maria'));
    expect(join('member', 'matched')).toContain(S13.joinMemberTouchNote);
    expect(join('admin', 'matched', true)).toContain('Your device asks for your unlock password. It says you add Maria and shows the code.');
    expect(join('member', 'matched', true)).toContain('Your device asks for your unlock password. It says you trust the admin of the team you asked to join.');
    expect(join('admin', 'touch')).toContain(S13.giveBusy);
    expect(join('admin', 'touch', true)).toContain('Waiting for your unlock password...');
    expect(join('admin', 'touch', true)).not.toContain('touch');
  });
});
