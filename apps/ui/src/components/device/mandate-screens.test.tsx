import { setReader } from '@suveren/approval-card/lib/tell-admin';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MandateDiff } from '@hap/core/mandate-change';
import {
  S13, GiveApprovers, giveBlocked, approverLines, limitRows, limitValueText, durationText, endDateText, giveErrorText, HeldBackList, EndMandate, ChangeMandate, JoinCompare, ColleagueList, joinErrorText, TeamChangesPanel, teamDiff, heldReason, groupCode, isExtendOnly,
  type HeldBackMandate, type TeamTerms, type JoinState,
} from '@suveren/approval-card/mandate-screens';
import { endIsDeviceSigned } from '../../lib/end-mandate';
import { spClient } from '../../lib/sp-client';

const text = (el: React.ReactElement): string => renderToStaticMarkup(el).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const noop = () => {};

const held = (over: Partial<HeldBackMandate>): HeldBackMandate => ({ mandateId: 'm1', profileName: 'Sales', title: null, ownerName: 'Anna Muster', ownerIsYou: false, reason: 'alarm', adminName: 'Dana Berg', workspace: 'team', ...over });
const own = (over: Partial<HeldBackMandate>): HeldBackMandate => held({ ownerIsYou: true, ownerName: null, title: 'Records · Meeting notes', profileName: 'Records', ...over });

// Approved On-hold mockup v2 (temp/onhold-mockup/onhold.html, maintainer 2026-11-24, DEC-109/110/111).
describe('screen 3: on hold (mockup v2)', () => {
  const t = (...ms: HeldBackMandate[]) => text(<HeldBackList mandates={ms} onGiveAgain={noop} onEnd={noop} />);
  const html = (...ms: HeldBackMandate[]) => renderToStaticMarkup(<HeldBackList mandates={ms} onGiveAgain={noop} onEnd={noop} />);
  it('shows nothing when nothing is held', () => expect(renderToStaticMarkup(<HeldBackList mandates={[]} />)).toBe(''));

  it('every gateway code goes to its place (the mockup table)', () => {
    for (const c of ['mandate_body_not_received', 'body_not_received', 'no_grant']) expect(heldReason(c)).toBe('not_received');
    for (const c of ['grant_check_required', 'mandate_not_granted', 'CHECK_REQUIRED', 'check_required']) expect(heldReason(c)).toBe('touch_missing');
    for (const c of ['owner_unknown', 'owner_not_this_person']) expect(heldReason(c)).toBe('waiting_confirm');
    expect(heldReason('given_on_removed_device')).toBe('device_removed');
    expect(heldReason('profile_hash_mismatch')).toBe('rules_changed');
    for (const c of ['mandate_body_mismatch', 'grant_mismatch', 'grant_invalid', 'grant_other_authorization', 'grant_other_team', 'mandate_body_refused', 'grant_version_refused']) expect(heldReason(c)).toBe('alarm');
    expect(heldReason('mandate_revoked')).toBe('ended');
    // recheck R4 F2: kept by the re-sync on the server's word alone; "ended" is not a card, "unknown" is the neutral on-hold card
    expect(heldReason('mandate_ended_at_server')).toBe('ended');
    expect(heldReason('mandate_unknown_at_server')).toBe('unknown');
    // recheck R4 F1: the server sent limits or a mandate that were not signed
    for (const c of ['bounds_mismatch', 'mandate_signature_invalid']) expect(heldReason(c)).toBe('alarm');
    // maintainer 2026-11-24: an unknown code is neutral, never the alarm.
    for (const c of ['mandate_unavailable', 'body_unavailable', 'owner_has_no_chain', 'something_new']) expect(heldReason(c)).toBe('unknown');
  });

  it('case 2: a give on its way is never shown on the gateway; an ended mandate is not on hold', () => {
    expect(html(own({ reason: 'not_received' }))).toBe('');
    expect(html(held({ reason: 'ended' }))).toBe('');
  });

  it('case 3: the alarm, own mandate, Personal workspace: no admin line, Give again and End', () => {
    const m = own({ reason: 'alarm', workspace: 'personal' });
    const s = t(m);
    expect(s).toContain(S13.heldTitle);
    expect(s).toContain('Records · Meeting notes');
    expect(s).toContain('✕ This mandate does not match what you confirmed.');
    expect(s).toContain('Your AI cannot use it. If you did not change it yourself, end it.');
    expect(s).not.toContain('tell your admin');
    expect(s).toContain('Give again'); expect(s).toContain('End');
    expect(html(m)).toContain('font-weight:700');
  });

  it('case 3: the alarm in a team says "tell your admin"; a colleague\'s: no button, only they can give it again', () => {
    expect(t(own({ reason: 'alarm', workspace: 'team' }))).toContain('end it and tell your admin.');
    const c = held({ reason: 'alarm' });
    const s = t(c);
    expect(s).toContain('Sales, from Anna Muster');
    expect(s).toContain('✕ This mandate does not match what Anna Muster confirmed.');
    expect(s).toContain('Only Anna Muster can give it again. Tell them, and tell your admin.');
    expect(html(c)).not.toContain('<button');
  });

  it('case 4: rules changed and touch missing: one button for one\'s own, none for a colleague\'s', () => {
    const r = t(own({ title: 'Email · Replies to customers', profileName: 'Email', reason: 'rules_changed' }));
    expect(r).toContain('The rules for Email changed after you gave this. Give it again under the new rules so your AI can use it.');
    expect(r).toContain('Give again'); expect(r).not.toMatch(/\bEnd\b/);
    expect(t(own({ reason: 'touch_missing' }))).toContain('None of your devices signed this mandate, so nothing can run under it. Give it again if you want your AI to use it.');
    const c = held({ reason: 'touch_missing' });
    expect(t(c)).toContain("None of Anna Muster's devices signed this mandate. Your AI cannot use it."); expect(t(c)).toContain('Only Anna Muster can give it again.');
    expect(html(c)).not.toContain('<button');
    expect(html(held({ reason: 'rules_changed' }))).not.toContain('<button');
  });

  it('case 5: unknown reason: the neutral sentence, Give again and End; never "does not match"', () => {
    const s = t(own({ reason: 'unknown' }));
    expect(s).toContain('This mandate is on hold. Your AI cannot use it until it is given again.');
    expect(s).toContain('Give again'); expect(s).toContain('End');
    expect(s).not.toContain('does not match');
  });

  it('C4: a mandate the gateway keeps but does not use offers "Remove from this computer"; nothing else does', () => {
    const r = (ms: HeldBackMandate[], onRemove?: () => void) => renderToStaticMarkup(<HeldBackList mandates={ms} onGiveAgain={noop} onEnd={noop} onRemove={onRemove} />);
    const kept = own({ reason: 'unknown', removable: true });
    const h = r([kept], noop);
    expect(h).toMatch(/<button[^>]*data-testid="held-remove"[^>]*>Remove from this computer<\/button>/);
    expect(S13.heldRemove).toBe('Remove from this computer');
    expect(text(<HeldBackList mandates={[kept]} onGiveAgain={noop} onEnd={noop} onRemove={noop} />)).toContain('This mandate is on hold. Your AI cannot use it until it is given again.');
    // while the gateway has not answered, the button waits (the card stays until the list is read again)
    expect(renderToStaticMarkup(<HeldBackList mandates={[kept]} onRemove={noop} removingId="m1" />)).toMatch(/data-testid="held-remove"[^>]*disabled=""|disabled=""[^>]*data-testid="held-remove"/);
    // not without the gateway's word, not for a colleague's, not for another reason, not on a host without the action
    expect(r([own({ reason: 'unknown' })], noop)).not.toContain('held-remove');
    expect(r([held({ reason: 'unknown', removable: true })], noop)).not.toContain('held-remove');
    expect(r([own({ reason: 'alarm', workspace: 'personal', removable: true })], noop)).not.toContain('held-remove');
    expect(r([kept])).not.toContain('held-remove');
  });

  it('C4: the gateway page passes the gateway\'s `removable` and the action through to the card', async () => {
    const { HeldBackHost } = await import('./HeldBackHost');
    const raw = { authorizationId: 'authz_k', mandateId: 'authz_k', code: 'mandate_unknown_at_server', profileName: 'Records', ownerIsYou: true, ownerName: null, adminName: null, workspace: 'personal' as const };
    expect(renderToStaticMarkup(<HeldBackHost held={[{ ...raw, removable: true }]} onGiveAgain={noop} onEnd={noop} onRemove={noop} />)).toContain('Remove from this computer');
    expect(renderToStaticMarkup(<HeldBackHost held={[raw]} onGiveAgain={noop} onEnd={noop} onRemove={noop} />)).not.toContain('Remove from this computer');
  });

  it('case 1: waiting for the admin to confirm a colleague is its own calm section, no button', () => {
    const w = held({ reason: 'waiting_confirm' });
    const s = t(w);
    expect(s).toContain(S13.heldWaitTitle); expect(s).toContain('Waiting');
    expect(s).toContain('Waiting for Dana Berg to confirm Anna Muster. Your AI cannot use this mandate until then.');
    expect(s).not.toContain(S13.heldTitle);
    expect(html(w)).not.toContain('<button');
  });

  it('the phone says "Give again with your screen lock" and its own title', () => {
    const s = text(<HeldBackList mandates={[own({ reason: 'unknown' })]} host="phone" onGiveAgain={noop} />);
    expect(s).toContain('Give again with your screen lock'); expect(s).toContain(S13.heldTitlePhone);
  });

  it('a host that cannot act shows the words without a dead button', () => {
    const h = renderToStaticMarkup(<HeldBackList mandates={[own({ reason: 'alarm', workspace: 'personal' })]} host="phone" />);
    expect(h).not.toContain('<button'); expect(text(<HeldBackList mandates={[own({ reason: 'alarm', workspace: 'personal' })]} host="phone" />)).toContain('end it.');
  });

  it('a colleague with no known name is never shown as "you"', () => {
    expect(t(held({ reason: 'alarm', ownerName: null }))).toContain('Sales, from someone in your team');
  });
});

describe('screen 4: End a mandate', () => {
  const facts = { profileName: 'Sales', limits: [{ label: 'Value of one offer', value: 'up to 500 EUR' }], activeUntil: '3 Dec 2026, 14:20' };
  const r = (state: Parameters<typeof EndMandate>[0]['state']) => text(<EndMandate facts={facts} state={state} onEnd={noop} onKeep={noop} />);
  it('confirm', () => {
    const s = r({ phase: 'confirm' });
    for (const x of [S13.endTitle, 'The mandate for Sales', S13.endAtOnce, S13.endFinal, 'up to 500 EUR', '3 Dec 2026, 14:20', S13.endNoTouch, S13.endButtonNamed('Sales'), S13.endKeep]) expect(s).toContain(x);
    expect(s).not.toContain('Touch ID to give');
  });
  it('UI review (DEC-88): the effect in a warning box, the safe option above, the destructive one in the outline style and naming what ends', () => {
    const html = renderToStaticMarkup(<EndMandate facts={facts} state={{ phase: 'confirm' }} onEnd={noop} onKeep={noop} />);
    expect(html).toMatch(/class="warn-box"[^]*Your AI stops using it at once/);
    expect(html.indexOf('data-testid="end-keep"')).toBeLessThan(html.indexOf('data-testid="end-confirm"'));
    expect(html).toMatch(/class="btn btn-outline-strong"[^>]*data-testid="end-confirm"[^>]*>End the mandate for Sales</);
  });
  it('busy disables both buttons', () => expect(renderToStaticMarkup(<EndMandate facts={facts} state={{ phase: 'busy' }} onEnd={noop} onKeep={noop} />).match(/disabled/g)?.length).toBe(2));
  it('result and errors', () => {
    expect(r({ phase: 'done' })).toBe(S13.endDone('Sales'));
    expect(r({ phase: 'error', code: 'already_ended' })).toContain(S13.endAlready);
    expect(r({ phase: 'error', code: 'unknown' })).toContain(S13.endUnknown);
    expect(r({ phase: 'error', code: 'offline' })).toContain(S13.endOffline);
  });
});

describe('the End route', () => {
  const answer = (status: number, body: unknown) => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    return spy;
  };
  it('posts the device-signed revoke and maps the gateway answers', async () => {
    const spy = answer(200, { ok: true });
    expect(await spClient.endMandate('authz_00000000-0000-0000-0000-000000000000')).toEqual({ ok: true });
    expect(String(spy.mock.calls[0][0])).toContain('/api/mandate/revoke');
    answer(422, { code: 'grant_refused', grantCode: 'mandate_revoked' });
    expect(await spClient.endMandate('authz_x')).toEqual({ ok: false, code: 'already_ended' });
    answer(502, {});
    expect(await spClient.endMandate('authz_x')).toEqual({ ok: false, code: 'offline' });
    vi.restoreAllMocks();
  });
  it('only a gateway with a device chain ends by device key', () => {
    expect(endIsDeviceSigned({ deviceKeysSwitch: true, access: 'password' }, { setUp: true })).toBe(true);
    expect(endIsDeviceSigned({ deviceKeysSwitch: true, access: 'password' }, { setUp: false })).toBe(false);
    expect(endIsDeviceSigned({ deviceKeysSwitch: false, access: 'legacy' }, { setUp: true })).toBe(false);
    expect(endIsDeviceSigned({ deviceKeysSwitch: true, access: 'password' }, null)).toBe(false);
  });
});

const baseDiff: MandateDiff = { rows: [], stays: [{ label: 'Offers per day', value: '10' }] };
const limitRow = { section: 'limit' as const, field: 'amount', label: 'Value of one offer', unit: 'currency:EUR', before: 500, after: 800, tag: 'More' as const };
const scopeRow = { section: 'scope' as const, field: 'region', label: 'Region', before: null, after: null, added: ['Switzerland'], tag: 'New' as const };
const change = (diff: MandateDiff, team = teamDiff(null, null), extra: object = {}) =>
  text(<ChangeMandate profileName="Sales" diff={diff} team={team} state={{ phase: 'review' }} onChange={noop} onCancel={noop} {...extra} />);

describe('screen 5: change a mandate', () => {
  it('lists only the differences, with the owner-only line and the touch', () => {
    const s = change({ ...baseDiff, rows: [limitRow, scopeRow], lastsUntil: { before: 1796000000, after: 1796600000, tag: 'More' }, intent: [{ kind: 'same', text: 'Follow up in ' }, { kind: 'del', text: 'Austria' }, { kind: 'add', text: 'Austria and Switzerland' }] }, teamDiff(null, null), { intentByAi: true });
    for (const x of [S13.changeTitle('Sales'), S13.changeOnlyListed, S13.changeOnlyOwner, S13.changeLimits, 'Value of one offer', S13.tagMore, S13.changeScope, 'Switzerland', S13.tagNew, S13.changeHowLong, S13.changeWhy, S13.changeFromAi, S13.changeStays, 'Offers per day: 10', S13.changeWhenTouch, S13.changeButton, S13.changeCancel]) expect(s).toContain(x);
  });
  it('covers approvers, approval count and team limits', () => {
    const before: TeamTerms = { approvers: ['Ben Huber', 'Carla Weiss'], approvals: 1, limits: [{ field: 'amount', label: 'Value of one offer', value: 2000, unit: 'EUR' }] };
    const after: TeamTerms = { approvers: ['Ben Huber', 'Dana Berg'], approvals: 2, limits: [{ field: 'amount', label: 'Value of one offer', value: 3000, unit: 'EUR' }] };
    const rows = teamDiff(before, after);
    expect(rows.map(r => r.key)).toEqual(['approvers', 'approvals', 'limit:amount']);
    expect(rows[2].tag).toBe('More');
    const s = change({ ...baseDiff, rows: [limitRow] }, rows);
    for (const x of [S13.changeApprovals, S13.changeApprovers, 'Dana Berg', 'Carla Weiss', S13.changeApprovalCount, 'Team limit: Value of one offer', '2000 EUR', '3000 EUR']) expect(s).toContain(x);
    expect(teamDiff(before, before)).toEqual([]);
  });
  it('a mode change shows as an approvals line', () => expect(change({ ...baseDiff, mode: { before: 'review', after: 'automatic', tag: 'More' }, rows: [limitRow] })).toContain(S13.changeMode));
  it('extend only', () => {
    const d: MandateDiff = { rows: [], stays: [], lastsUntil: { before: 1796000000, after: 1797000000, tag: 'More' } };
    expect(isExtendOnly(d, [])).toBe(true);
    const s = change(d);
    expect(s).toContain(S13.extendTitle('Sales')); expect(s).toContain(S13.extendNothingElse); expect(s).toContain(S13.extendButton); expect(s).not.toContain(S13.changeOnlyListed);
  });
  it('version move', () => expect(change({ ...baseDiff, rows: [limitRow], versionMove: { from: '0.2', to: '0.3' } })).toContain('from version 0.2 to 0.3'));
  it('result and errors', () => {
    const r = (state: Parameters<typeof ChangeMandate>[0]['state']) => text(<ChangeMandate profileName="Sales" diff={baseDiff} team={[]} state={state} onChange={noop} onCancel={noop} />);
    expect(r({ phase: 'done' })).toBe(S13.changeDone('Sales'));
    expect(r({ phase: 'error', code: 'changed_since_proposal' })).toContain(S13.changeChangedSince);
    expect(r({ phase: 'error', code: 'no_change' })).toContain(S13.changeNoChange);
    expect(r({ phase: 'error', code: 'not_your_mandate' })).toContain(S13.changeNotYours);
    expect(r({ phase: 'error', code: 'mandate_not_active' })).toContain(S13.changeNotActive);
    expect(r({ phase: 'error', code: 'cancelled' })).toContain(S13.changeCancelled);
  });
});

describe('screen 2: identity codes at the join (DEC-73, typed codes)', () => {
  const facts = { memberName: 'Dana Berg', adminName: 'Anna Muster', teamName: 'Muster GmbH', yourCode: '731422085561094233750001' };
  const view = (role: 'admin' | 'member', state: JoinState, over: Partial<typeof facts & { anchor: 'none' | 'ok' | 'invalid' }> = {}, typed = '') =>
    <JoinCompare role={role} facts={{ ...facts, ...over }} state={state} typed={typed} onType={noop} onCheck={noop} onSign={noop} />;
  it('groups a code in fours', () => expect(groupCode('73142208556109423375')).toBe('7314 2208 5561 0942 3375'));
  it('admin screen: own code, a field for the member\'s code, nothing the gateway did not answer', () => {
    const s = text(view('admin', { phase: 'compare' }));
    for (const x of [S13.joinAdminTitle('Dana Berg', 'Muster GmbH'), S13.joinAdminIntro('Dana Berg'), S13.joinNameNotChecked('Dana Berg'), S13.joinYourCode, '7314 2208 5561 0942 3375 0001', S13.joinRead('Dana Berg'), S13.joinAdminType('Dana Berg'), S13.joinCheck]) expect(s).toContain(x);
    expect(s).not.toContain(S13.joinAddButton('Dana Berg'));
  });
  it('an existing member being put on the list gets the words for that, not "asked to join"', () => {
    const a = text(view('admin', { phase: 'compare' }, { existing: true } as never));
    expect(a).toContain(S13.joinExistingTitle('Dana Berg')); expect(a).toContain(S13.joinExistingIntro('Dana Berg'));
    expect(a).not.toContain(S13.joinAdminIntro('Dana Berg'));
    const m = text(view('member', { phase: 'compare' }, { existing: true } as never));
    expect(m).toContain(S13.listMemberIntro('Muster GmbH', 'Anna Muster')); expect(m).not.toContain(S13.joinMemberIntro('Muster GmbH', 'Anna Muster'));
    expect(text(view('admin', { phase: 'done' }, { existing: true } as never))).toBe(S13.joinExistingDone('Dana Berg'));
    expect(text(view('member', { phase: 'done' }, { existing: true } as never))).toBe(S13.listMemberDone('Muster GmbH'));
  });
  it('member screen: own code first, the admin\'s code is typed, the touch is not offered yet', () => {
    const s = text(view('member', { phase: 'compare' }));
    for (const x of [S13.joinMemberTitle('Anna Muster'), S13.joinMemberIntro('Muster GmbH', 'Anna Muster'), S13.joinRead('Anna Muster'), S13.joinMemberType('Anna Muster'), S13.joinCheck]) expect(s).toContain(x);
    expect(s).not.toContain(S13.joinMemberTrust('Anna Muster'));
    expect(renderToStaticMarkup(view('member', { phase: 'compare' }))).toContain('inputMode="numeric"');
  });
  it('a wrong code shows the design text and the tries left, on each side', () => {
    expect(text(view('member', { phase: 'wrong', triesLeft: 2 }))).toContain(`${S13.joinWrongMember} ${S13.joinTriesLeft(2)}`);
    expect(text(view('admin', { phase: 'wrong', triesLeft: 1 }))).toContain(`${S13.joinWrongAdmin('Dana Berg')} 1 try left.`);
  });
  it('three wrong codes close the side with the signed-off texts and offer no field', () => {
    const m = renderToStaticMarkup(view('member', { phase: 'locked' }));
    expect(text(view('member', { phase: 'locked' }))).toBe(`${S13.joinTriesUsed} ${S13.joinMemberDifferResult}`);
    expect(text(view('admin', { phase: 'locked' }))).toBe(`${S13.joinTriesUsed} ${S13.joinDifferResult('Dana Berg')}`);
    expect(m).not.toContain('<input');
  });
  it('member: after the right code the touch button names the admin, and the touch is explained', () => {
    const s = text(view('member', { phase: 'matched' }));
    expect(s).toContain(S13.joinMemberTrust('Anna Muster')); expect(s).toContain(S13.joinMemberTouchNote);
    expect(renderToStaticMarkup(view('member', { phase: 'matched' }))).not.toContain('<input');
  });
  it('admin: the Add button stays OFF until the member\'s anchor is there and verified', () => {
    const off = renderToStaticMarkup(view('admin', { phase: 'matched' }, { anchor: 'none' }));
    expect(off).toMatch(/data-testid="join-sign"[^>]*disabled/); expect(text(view('admin', { phase: 'matched' }, { anchor: 'none' }))).toContain(S13.joinAnchorWaiting('Dana Berg'));
    const bad = renderToStaticMarkup(view('admin', { phase: 'matched' }, { anchor: 'invalid' }));
    expect(bad).toMatch(/data-testid="join-sign"[^>]*disabled/); expect(text(view('admin', { phase: 'matched' }, { anchor: 'invalid' }))).toContain(S13.joinAnchorInvalid('Dana Berg'));
    const on = renderToStaticMarkup(view('admin', { phase: 'matched' }, { anchor: 'ok' }));
    expect(on).not.toMatch(/data-testid="join-sign"[^>]*disabled/); expect(text(view('admin', { phase: 'matched' }, { anchor: 'ok' }))).toContain(S13.joinAddButton('Dana Berg'));
  });
  it('while the touch is asked for, nothing can be pressed twice', () => {
    expect(renderToStaticMarkup(view('admin', { phase: 'touch' }, { anchor: 'ok' }))).toMatch(/data-testid="join-sign"[^>]*disabled/);
    expect(renderToStaticMarkup(view('member', { phase: 'checking' }, {}, '4721'))).toMatch(/data-testid="join-check"[^>]*disabled/);
  });
  it('a failed touch keeps the match and says so; a failed check says why', () => {
    const s = text(view('member', { phase: 'error', text: S13.joinErrTouch, matched: true }));
    expect(s).toContain(S13.joinErrTouch); expect(s).toContain(S13.joinMemberTrust('Anna Muster'));
    const c = renderToStaticMarkup(view('member', { phase: 'error', text: S13.joinErrOffline }));
    expect(c).toContain('<input'); expect(text(view('member', { phase: 'error', text: S13.joinErrOffline }))).toContain(S13.joinErrOffline);
  });
  it('results', () => {
    expect(text(view('admin', { phase: 'done' }))).toBe(S13.joinAdminDone('Dana Berg'));
    // Waiting for the admin: the own code and its reading line stay (owner, 2026-12-28), so the admin can still be read it.
    const w = text(view('member', { phase: 'waiting' }));
    expect(w.startsWith(S13.joinWaiting('Anna Muster'))).toBe(true);
    for (const x of [S13.joinYourCode, '7314 2208 5561 0942 3375 0001', S13.joinRead('Anna Muster')]) expect(w).toContain(x);
    expect(text(view('member', { phase: 'done' }))).toBe(S13.joinMemberDone('Muster GmbH', 'Anna Muster'));
  });
  it('gateway codes become sentences; an unknown code is the plain "did not work"', () => {
    expect(joinErrorText('check_failed')).toBe(S13.joinErrTouch);
    expect(joinErrorText('as_unreachable')).toBe(S13.joinErrOffline);
    expect(joinErrorText('LIST_HEAD_MOVED')).toBe(S13.joinErrMoved);
    expect(joinErrorText('no_member_list')).toBe(S13.joinErrTrust);
    expect(joinErrorText('member_has_no_chain', 'Dana Berg')).toBe(S13.joinErrNoChain('Dana Berg'));
    expect(joinErrorText('whatever')).toBe(S13.joinErrOther);
  });
  it('no word of the old terms in the join texts', () => {
    const all = [S13.joinYourCode, S13.joinCheck, S13.joinWrongMember, S13.joinMemberTouchNote, S13.joinAddButton('A'), S13.joinMemberTrust('A'), S13.joinErrOther, S13.joinRead('A')].join(' ');
    for (const w of [/\bagent\b/i, /\bSP\b/, /Authority Server/, /fingerprint/i]) expect(all).not.toMatch(w);
  });
  it('colleagues list', () => {
    const s = text(<ColleagueList adminName="Anna Muster" colleagues={[{ name: 'Ben Huber', confirmedBy: 'Anna Muster' }, { name: 'Anna Muster', confirmedBy: 'you' }]} />);
    for (const x of [S13.colleaguesTitle, 'confirmed by Anna Muster', S13.confirmedByYou, S13.colleaguesWhy('Anna Muster')]) expect(s).toContain(x);
  });
});

describe('the join routes (DEC-73 step 4 wiring)', () => {
  const answer = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  afterEach(() => { vi.restoreAllMocks(); });
  it('member check: posts only the typed code to the gateway\'s own route, and passes the answer on', async () => {
    const spy = answer(200, { ok: true, match: false, triesLeft: 2 });
    const r = await spClient.memberJoin.check('t 1', '4721 8830');
    expect(r).toMatchObject({ ok: true, match: false, triesLeft: 2 });
    const [url, init] = spy.mock.calls[0];
    expect(String(url)).toBe('/api/team-join/member/t%201/check');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ code: '4721 8830' });
  });
  it('a refusal is a code, not a throw; tries used keeps its code', async () => {
    answer(423, { ok: false, code: 'tries_used', triesLeft: 0 });
    expect(await spClient.adminJoin.check('t1', 'u1', '1')).toEqual({ ok: false, code: 'tries_used', triesLeft: 0 });
  });
  it('an unreachable gateway and an answer of another shape are codes too', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'));
    expect(await spClient.memberJoin.view('t1')).toEqual({ ok: false, code: 'as_unreachable' });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>', { status: 502 }));
    expect(await spClient.memberJoin.anchor('t1')).toEqual({ ok: false, code: 'other' });
  });
  it('the touch routes carry no body of the page\'s own choosing', async () => {
    const spy = answer(200, { ok: true, version: 3 });
    await spClient.adminJoin.add('t1', 'u1');
    const [url, init] = spy.mock.calls[0];
    expect(String(url)).toBe('/api/team-join/admin/t1/u1/add');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({});
  });
});

describe('the held-back, preview and change routes (step 13 wiring)', () => {
  const answer = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  afterEach(() => { vi.restoreAllMocks(); });

  it('held-back: reads the gateway\'s verdicts; null when it cannot say (no chain, error); the call is a plain GET', async () => {
    const spy = answer(200, { held: [{ authorizationId: 'a', mandateId: 'm', code: 'mandate_body_not_received', profileName: 'Sales', ownerIsYou: true, ownerName: null, adminName: null }] });
    const r = await spClient.getHeldBack();
    expect(r?.[0]).toMatchObject({ code: 'mandate_body_not_received', profileName: 'Sales' });
    expect(String(spy.mock.calls[0][0])).toContain('/api/mandate/held-back');
    expect(spy.mock.calls[0][1]?.method ?? 'GET').toBe('GET');
    answer(409, { code: 'not_set_up' });
    expect(await spClient.getHeldBack()).toBeNull();
  });

  it('preview: the diff and team terms from the gateway; its refusals become codes', async () => {
    const spy = answer(200, { profileName: 'Sales', diff: baseDiff, before: null, after: null });
    const r = await spClient.previewMandateChange('authz_x', { durationHours: 5 });
    expect(r).toMatchObject({ ok: true, profileName: 'Sales' });
    expect(String(spy.mock.calls[0][0])).toContain('/api/mandate/change-preview?authorizationId=authz_x&changes=');
    answer(422, { code: 'no_change' });
    expect(await spClient.previewMandateChange('authz_x', {})).toEqual({ ok: false, code: 'no_change' });
    answer(500, {});
    expect(await spClient.previewMandateChange('authz_x', {})).toEqual({ ok: false, code: 'other' });
  });

  it('change: posts the diff that was shown; a cancelled touch, a changed mandate and others map to the screen\'s codes', async () => {
    const spy = answer(200, { ok: true });
    expect(await spClient.changeMandate('authz_x', { durationHours: 5 }, baseDiff)).toEqual({ ok: true });
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({ authorizationId: 'authz_x', changes: { durationHours: 5 }, sealedDiff: baseDiff });
    answer(422, { code: 'grant_refused', grantCode: 'check_failed' });
    expect(await spClient.changeMandate('authz_x', {}, baseDiff)).toEqual({ ok: false, code: 'cancelled' });
    answer(422, { code: 'changed_since_proposal' });
    expect(await spClient.changeMandate('authz_x', {}, baseDiff)).toEqual({ ok: false, code: 'changed_since_proposal' });
    answer(500, {});
    expect(await spClient.changeMandate('authz_x', {}, baseDiff)).toEqual({ ok: false, code: 'other' });
  });
});

describe('screen 1: give a mandate (review step, chain accounts)', () => {
  const people = [{ userId: 'u1', name: 'Ben Huber' }, { userId: 'u2', name: 'Carla Weiss' }, { userId: 'me', name: 'Me' }];
  const list = (unconfirmed: string[] | null) => approverLines(people, unconfirmed === null ? null : new Set(unconfirmed));
  const view = (unconfirmed: string[] | null) => text(<GiveApprovers capText="500 EUR" count={2} approvers={list(unconfirmed)} adminName="Anna Muster" ownId="me" />);
  it('names the cap, the count and the people; your own row explains', () => {
    const s = view(['u2']);
    expect(s).toContain('Above 500 EUR, 2 of these people must approve first:');
    expect(s).toContain('Ben Huber'); expect(s).toContain('confirmed by Anna Muster'); expect(s).toContain('not confirmed by your admin yet');
    expect(s).toContain(S13.giveYouNote);
  });
  it('no cap: the header says the approvers gate nothing, and there is no "You" row (its note would be untrue)', () => {
    const s = text(<GiveApprovers capText={null} count={1} approvers={list([])} adminName="Anna Muster" ownId="me" />);
    expect(s).toContain(S13.giveApproversAll(1));
    expect(s).not.toContain(S13.giveYouNote);
    expect(s).not.toMatch(/must approve/);
  });
  it('no cap and the giver the only approver: one true sentence, no header over an empty list', () => {
    const s = text(<GiveApprovers capText={null} count={1} approvers={approverLines([{ userId: 'me', name: 'Me' }], new Set())} adminName="A" ownId="me" />);
    expect(s).toBe(S13.giveApproversNoneOther);
    expect(s).not.toContain(S13.giveApproversAll(1));
  });
  it('nobody can approve above the cap (only hard caps, too few approvers, the giver alone): no "must approve first", no "You" note, the refusal instead', () => {
    const refused = 'If an action breaks a cap (500 EUR), it is refused. Nobody can approve it.';
    for (const capText of [null, '500 EUR']) {
      const s = text(<GiveApprovers capText={capText} anyCap allCapsText="500 EUR" cannotClear refusedLine={refused} count={2} approvers={list([])} adminName="Anna Muster" ownId="me" />);
      expect(s).toContain(refused);
      expect(s).not.toMatch(/must approve/);
      expect(s).not.toContain(S13.giveYouNote);
      expect(s).not.toContain(S13.giveApproversAll(2));
    }
  });
  it('a cap that counts over time or several caps: labelled, "when an action goes over"; caps nobody can approve past are named as refused', () => {
    expect(text(<GiveApprovers capText="Daily total 500 EUR" capForm="one" count={1} approvers={list([])} adminName="A" ownId="me" />))
      .toContain('When an action goes over the cap (Daily total 500 EUR), 1 of these people must approve it first:');
    const mixed = text(<GiveApprovers capText="100 EUR" anyCap allCapsText="Amount 100 EUR, Daily total 500 EUR" refusedLine="If an action breaks the other cap (Daily total 500 EUR), it is refused. Nobody can approve it." count={1} approvers={list([])} adminName="A" ownId="me" mode="automatic" />);
    expect(mixed).toContain('Above 100 EUR, 1 of these people must approve first:');
    expect(mixed).toContain('If an action breaks the other cap (Daily total 500 EUR), it is refused. Nobody can approve it.');
    expect(mixed).toContain('Up to Amount 100 EUR, Daily total 500 EUR your AI acts alone.');
    expect(mixed).toContain(S13.giveYouNote);
  });
  it('an unconfirmed approver blocks with the reason and one next step', () => {
    expect(view(['u2'])).toContain('Carla Weiss is not confirmed by your admin yet. They cannot approve until Anna Muster confirms them. Ask Anna Muster to confirm them.');
    expect(giveBlocked(list(['u2']), 'me')).toBe(true);
    expect(giveBlocked(list([]), 'me')).toBe(false);
    expect(giveBlocked(list(['me']), 'me')).toBe(false);
  });
  it('before the first give nothing is claimed as confirmed (interim source)', () => {
    const s = view(null);
    expect(s).not.toContain('confirmed by Anna'); expect(s).toContain(S13.giveApproversChecked); expect(giveBlocked(list(null), 'me')).toBe(false);
  });
  it('limits show profile labels and units', () => {
    const schema = { fields: { amount: { displayName: 'Value of one offer', unit: 'currency:EUR' }, per_day: { displayName: 'Offers per day', unit: 'count' } } };
    expect(limitRows({ profile: 'x', amount: 500, per_day: 10, other: 3 }, schema)).toEqual([
      { key: 'amount', label: 'Value of one offer', value: '€500' }, { key: 'per_day', label: 'Offers per day', value: '10' }, { key: 'other', label: 'other', value: '3' }]);
    expect(limitValueText({ unit: 'percent' }, 5)).toBe('5%');
  });
  it('end date next to the duration', () => {
    expect(durationText(14 * 86400)).toBe('14 days'); expect(durationText(3600)).toBe('1 hour');
    expect(endDateText(Date.UTC(2026, 10, 19, 12), 86400)).toMatch(/2026/);
    expect(S13.giveUntil('14 days', '3 Dec 2026, 14:20')).toBe('14 days (until 3 Dec 2026, 14:20)');
    expect(S13.giveDone('Sales', '3 Dec 2026, 14:20')).toBe('Done. The mandate for Sales is active until 3 Dec 2026, 14:20.');
  });
  it('refusals map to the mockup texts 218 to 224', () => {
    expect(giveErrorText({ code: 'cap_exceeded' })).toBe(S13.giveErrCap);
    expect(giveErrorText({ code: 'approvers_unavailable' })).toBe(S13.giveErrApprovers);
    // The gateway's own member-list refusals (mandate-grants.ts) have their own words, never the generic "did not accept".
    expect(giveErrorText({ code: 'approver_not_in_team_list' })).toBe(S13.giveErrApproverNotInList);
    expect(giveErrorText({ code: 'team_list_unavailable' })).toMatch(/^Your team's member list could not be checked\. Nothing changed\. Open Team on this computer: if it shows a step, do it\. If not, try again later\./);
    // Who reads decides the ending: the admin is never told to ask the admin.
    setReader({ kind: 'admin' });
    expect(giveErrorText({ code: 'team_list_unavailable' })).toMatch(/try again later\.$/);
    setReader({ kind: 'member', adminName: 'Nora Admin' });
    expect(giveErrorText({ code: 'team_list_unavailable' })).toMatch(/Tell Nora Admin, your team admin\.$/);
    setReader({ kind: 'unknown' });
    // A team with no list at all is not "try again": it says the admin starts the list (team approval S1).
    expect(giveErrorText({ code: 'team_list_missing' })).toBe(S13.giveErrTeamListMissing);
    expect(S13.giveErrTeamListMissing).toContain('no member list');
    expect(giveErrorText({ code: 'as_unreachable' })).toBe(S13.endOffline);
    expect(giveErrorText({ code: 'approver_has_no_chain' })).toBe(S13.giveErrNoChain);
    // the approvers are named when the page knows them
    expect(giveErrorText({ code: 'approver_has_no_chain', approverNames: ['Colleague'] })).toBe('Colleague has not finished setting up Suveren yet. Nothing changed. Ask them to finish it.');
    expect(giveErrorText({ code: 'approver_has_no_chain', approverNames: ['Ben', 'Cara', 'Dora'] })).toMatch(/^Ben, Cara and Dora have not finished setting up Suveren yet/);
    expect(giveErrorText({ code: 'approver_has_no_chain', approverNames: [] })).toBe(S13.giveErrNoChain);
    expect(giveErrorText({ code: 'check_failed', reason: 'user_cancelled' })).toBe(S13.giveErrCancelled);
    expect(giveErrorText({ code: 'check_failed', reason: 'check_failed' })).toBe(S13.giveErrTouch);
    expect(giveErrorText({ code: 'delivery_failed' })).toBe(S13.giveErrNotDelivered);
    expect(giveErrorText({ code: 'grant_not_recorded' })).toBe(S13.giveErrNotAccepted);
  });
  it('the sign route keeps the old message and adds the code', async () => {
    const { MandateSignError } = await import('../../lib/sp-client');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'mandate_refused', message: 'nope', code: 'grant_refused', grantCode: 'cap_exceeded' }), { status: 422, headers: { 'content-type': 'application/json' } }));
    const err = await spClient.signMandate({ team: 'personal', profile: 'p', limits: {}, scope: {}, intent: 'i', mode: 'review', ttlSeconds: 1, title: 't', discloseIdentity: false }).catch(e => e);
    expect(err).toBeInstanceOf(MandateSignError); expect(err).toBeInstanceOf(Error); expect(err.code).toBe('cap_exceeded');
    vi.restoreAllMocks();
  });
});

describe('prepare (the gateway\'s checked plan) and the bound give', () => {
  const answer = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  afterEach(() => { vi.restoreAllMocks(); });

  it('prepare posts the request as it would be given and returns the gateway\'s plan; a refusal is the gateway\'s own message', async () => {
    const plan = { planHash: 'sha256:x', profileId: 'sales@0.4', profileName: 'Sales', profileHash: 'sha256:p', mode: 'review', ttlSeconds: 3600, expiresAt: 1, bounds: [], scope: [], intent: 'why', team: null, blocked: null };
    const spy = answer(200, plan);
    const r = await spClient.prepareMandate({ team: 'personal', profile: 'sales' });
    expect(r).toEqual({ ok: true, prepared: plan });
    expect(String(spy.mock.calls[0][0])).toContain('/api/mandate/prepare');
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({ team: 'personal', profile: 'sales' });
    answer(422, { code: 'mandate_refused', message: 'Unknown field' });
    expect(await spClient.prepareMandate({})).toMatchObject({ ok: false });
  });

  it('the give echoes the plan hash; a changed plan has its own sentence', async () => {
    const spy = answer(200, { authorizationId: 'a' });
    await spClient.signMandate({ team: 'personal', profile: 'p', limits: {}, scope: {}, intent: 'i', mode: 'review', ttlSeconds: 1, title: 't', discloseIdentity: false, planHash: 'sha256:abc' });
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body)).planHash).toBe('sha256:abc');
    expect(giveErrorText({ code: 'changed_since_prepare' })).toBe(S13.giveErrChanged);
    expect(giveErrorText({ code: 'prepare_required' })).toBe(S13.giveErrChanged);
  });

  it('approver states come from the gateway\'s plan: before it answers nothing is known, then confirmed or unconfirmed', () => {
    const lines = (ids: Set<string> | null) => approverLines([{ userId: 'a', name: 'Anna' }, { userId: 'b', name: 'Bernd' }], ids).map(l => l.state);
    expect(lines(null)).toEqual(['unknown', 'unknown']);
    expect(lines(new Set(['b']))).toEqual(['confirmed', 'unconfirmed']);
  });
});

describe('on hold is never also Active (one source for the list and the cards)', () => {
  it('only a give on its way and an ended mandate stay out of the held set', async () => {
    const { isHeldShown } = await import('./HeldBackHost');
    for (const r of ['alarm', 'rules_changed', 'touch_missing', 'unknown', 'waiting_confirm'] as const) expect(isHeldShown(r)).toBe(true);
    expect(isHeldShown('not_received')).toBe(false); expect(isHeldShown('ended')).toBe(false);
  });
});

describe('the person\'s own mandate from before device keys (held-diagnosis 2026-12-28)', () => {
  // The gate's verdict for a 0.8 mandate that names the person's identity from before the move to device keys (mandate-grants.ts step 0).
  const raw = (over: Record<string, unknown> = {}) => ({
    authorizationId: 'authz_b6d64df0-0000-4000-8000-000000000000', mandateId: 'mid_customer_care', code: 'owner_unknown', ownerIsYou: true, ownerName: null,
    adminName: 'Anna', workspace: 'team' as const, profileName: 'Customers', title: 'Customer care', ...over,
  });
  const render = async (held: ReturnType<typeof raw>[]) => {
    const { HeldBackHost } = await import('./HeldBackHost');
    return renderToStaticMarkup(<HeldBackHost held={held} onGiveAgain={noop} onEnd={noop} />);
  };

  it('is "given without your touch" with Give again, never "Waiting for <you> to confirm someone"', async () => {
    for (const code of ['owner_unknown', 'owner_not_this_person']) {
      const html = await render([raw({ code })]);
      expect(html).not.toContain('held-waiting-card');
      expect(html).toContain('data-testid="held-card"');
      expect(html).toContain('data-reason="touch_missing"');
      expect(html).toContain('data-testid="held-give-again"');
      expect(html).toContain('Customer care');
      expect(html).not.toContain('Waiting for Anna');
    }
  });

  it('a colleague\'s mandate with the same verdict still waits for the admin, with no button', async () => {
    const html = await render([raw({ ownerIsYou: false, ownerName: 'Ben' })]);
    expect(html).toContain('held-waiting-card');
    expect(html).not.toContain('data-testid="held-card"');
    expect(html).not.toContain('held-give-again');
  });

  it('the list and the cards file it the same way (on hold, so never also Active)', async () => {
    const { hostHeldReason, isHeldShown } = await import('./HeldBackHost');
    expect(hostHeldReason(raw())).toBe('touch_missing');
    expect(isHeldShown(hostHeldReason(raw()))).toBe(true);
    expect(hostHeldReason(raw({ ownerIsYou: false }))).toBe('waiting_confirm');
    // every other verdict of the person's own mandate keeps its place
    expect(hostHeldReason(raw({ code: 'grant_invalid' }))).toBe('alarm');
    expect(hostHeldReason(raw({ code: 'mandate_body_not_received' }))).toBe('not_received');
  });
});

describe('removing someone from the team (team approval S2)', () => {
  const admin = { role: 'admin' as const, version: 3, yourCode: '1', remove: [], replace: [], resign: false, handover: null, candidates: [{ did: 'did:key:zBen', name: 'Ben Colleague' }, { did: 'did:key:zCora', name: 'Cora Colleague' }] };
  const props = (over: Partial<Parameters<typeof TeamChangesPanel>[0]> = {}) => ({
    changes: admin, busy: false, typed: {}, chosen: '', wrong: {}, result: null,
    actions: { remove: noop, replaceType: noop, replaceCheck: noop, replace: noop, resign: noop, handoverChoose: noop, handoverOffer: noop, handoverBuild: noop, handoverSign: noop, handoverWithdraw: noop, removeChoose: noop },
    ...over,
  });
  it('the admin may pick any listed colleague to remove; the button waits for a choice and names the person', () => {
    const a = renderToStaticMarkup(<TeamChangesPanel {...props()} />);
    expect(a).toContain(S13.changesRemoveTitle); expect(a).toContain(S13.changesRemoveIntro); expect(a).toContain('Ben Colleague'); expect(a).toContain('Cora Colleague');
    expect(a).toMatch(/data-testid="changes-remove-member-button"[^>]*disabled/);
    const b = renderToStaticMarkup(<TeamChangesPanel {...props({ removeChosen: 'did:key:zBen' })} />);
    expect(b).toContain(S13.changesRemoveButton('Ben Colleague'));
    expect(b).not.toMatch(/data-testid="changes-remove-member-button"[^>]*disabled/);
  });
  it('while it runs, a computer that signs with the unlock password never says "Waiting for your touch" (text round 2027-01-01)', () => {
    const pw = renderToStaticMarkup(<TeamChangesPanel {...props({ removeChosen: 'did:key:zBen', busy: true, byPassword: true })} />);
    expect(pw).toContain(S13.joinBusyPassword); expect(pw).not.toContain(S13.giveBusy);
    const touch = renderToStaticMarkup(<TeamChangesPanel {...props({ removeChosen: 'did:key:zBen', busy: true })} />);
    expect(touch).toContain(S13.giveBusy);
  });
  it('a team of one has nobody to remove', () => {
    expect(renderToStaticMarkup(<TeamChangesPanel {...props({ changes: { ...admin, candidates: [] } })} />)).not.toContain(S13.changesRemoveTitle);
  });
  it('the refusals of a leave and of a removal have their own words', () => {
    expect(joinErrorText('admin_cannot_leave')).toBe(S13.leaveErrAdmin);
    expect(joinErrorText('not_a_member')).toBe(S13.changesErrNotMember);
  });
});
