// @vitest-environment jsdom
/**
 * A refused change or extension says why, in the gateway's own words (found 2027-01-02: Extend in a team whose admin had not enabled the
 * new version said "The mandate was not ended. Nothing changed. Try again.", the sentence of a failed End). From the gateway's answer to
 * the words on the screen: fetch is the only stand-in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { S13, changeErrorText, type ChangeRefusal } from '@suveren/approval-card/mandate-screens';

vi.mock('../../lib/use-check-modes', () => ({ useCheckModes: () => undefined }));
const { ChangeMandateHost } = await import('./ChangeMandateHost');
const { spClient } = await import('../../lib/sp-client');

const NOT_ENABLED = 'Setup 0.7 is not enabled in "Sales Vienna". Ask an admin of "Sales Vienna" to enable Setup 0.7 and name who may give its mandates.';
const answer = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const refused = (body: Record<string, unknown>) => answer(422, { error: 'mandate_refused', ...body });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const shown = async () => {
  render(<ChangeMandateHost authorizationId="authz_x" changes={{ durationHours: 24 }} onChanged={() => {}} onClose={() => {}} />);
  return (await screen.findByRole('alert')).textContent;
};
const signed = async () => {
  const r = await spClient.changeMandate('authz_x', {}, {});
  if (r.ok) throw new Error('not refused');
  return changeErrorText(r as ChangeRefusal);
};

describe('the Extend and Change screen, when the change cannot be prepared', () => {
  it('the team has not enabled the version: the gateway\'s own sentence', async () => {
    refused({ code: 'profile_not_enabled', message: NOT_ENABLED });
    expect(await shown()).toBe(NOT_ENABLED);
  });
  it.each([
    ['gateway_outdated', 'Update the gateway first: it does not know version 0.7 of Setup.'],
    ['not_a_grantor', 'Only Setup\'s approvers in "Sales Vienna" can give this mandate, and the signed-in person is not one of them.'],
    ['mandate_not_readable', 'This mandate\'s intent is not on this gateway, so it cannot be changed here.'],
    [undefined, 'This mandate belongs to a workspace you are not in.'],
  ])('%s: the gateway\'s own sentence', async (code, message) => {
    refused({ ...(code ? { code } : {}), message });
    expect(await shown()).toBe(message);
  });
  it('a refusal worded for the AI gets the page\'s own words', async () => {
    refused({ code: 'duration_too_long', message: '60 days is too long (duration_hours 720). Ask the person for 30 days or less.', maxSeconds: 30 * 86400 });
    expect(await shown()).toBe('This mandate can last at most 30 days. Choose 30 days or less.');
    cleanup();
    refused({ code: 'value_needed', message: 'setup 0.7 needs a value this mandate does not have yet: Briefs per day. Ask the person, and include it in the change.', fields: ['Briefs per day'] });
    expect(await shown()).toBe('The new version of this area needs a value for: Briefs per day. Choose Edit and set it.');
  });
  it('no usable answer: it says so, and never speaks of ending, nor shows an internal error', async () => {
    answer(500, { error: 'internal', message: 'ECONNREFUSED 127.0.0.1' });
    expect(await shown()).toBe(S13.changeOther);
    expect(S13.changeOther).not.toMatch(/ended/);
  });
});

describe('the signature of a change is refused', () => {
  it('the rights changed meanwhile: the gateway\'s own sentence', async () => {
    refused({ code: 'profile_not_enabled', message: NOT_ENABLED });
    expect(await signed()).toBe(NOT_ENABLED);
  });
  it('a grant refusal with words of its own on the give page has the same words here; any other shows the gateway\'s', async () => {
    refused({ code: 'grant_refused', grantCode: 'cap_exceeded', message: 'daily_max 9 > 5' });
    expect(await signed()).toBe(S13.giveErrCap);
    refused({ code: 'grant_refused', grantCode: 'mandate_revoked', message: 'This mandate was ended.' });
    expect(await signed()).toBe('This mandate was ended.');
  });
  it('the codes that had their own words keep them', async () => {
    refused({ code: 'changed_since_proposal', message: 'x' });
    expect(await signed()).toBe(S13.changeChangedSince);
    refused({ code: 'grant_refused', grantCode: 'check_failed', message: 'x' });
    expect(await signed()).toBe(S13.changeCancelled);
  });
});
