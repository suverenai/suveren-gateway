import { describe, it, expect, vi, afterEach } from 'vitest';
import { spClient, MandateSignError } from './sp-client';
import { AUTOMATION_REFUSAL } from '@suveren/approval-card/lib/automation';
import { giveErrorText, changeErrorText } from '@suveren/approval-card/mandate-screens';

/** Giving, changing and extending a mandate is a signature: a browser that announces automation may not do it (as for approvals). */
describe('signing a mandate in an automated browser', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setWebdriver = (v: boolean) => Object.defineProperty(globalThis, 'navigator', { value: { webdriver: v }, configurable: true });
  afterEach(() => { if (original) Object.defineProperty(globalThis, 'navigator', original); vi.restoreAllMocks(); });

  const give = { team: 'personal', profile: 'p', limits: {}, scope: {}, intent: 'i', mode: 'review' as const, ttlSeconds: 60, title: 't', discloseIdentity: false };
  const renew = { authorizationId: 'a', profileId: 'p', groupId: 'g', bounds: {}, context: {}, intent: 'i', mode: 'review' as const, domain: 'd', ttlSeconds: 60 };

  it('refuses give, change and extend without any request', async () => {
    setWebdriver(true);
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    await expect(spClient.signMandate(give)).rejects.toMatchObject({ code: 'automation', message: AUTOMATION_REFUSAL });
    await expect(spClient.signMandate(give)).rejects.toBeInstanceOf(MandateSignError);
    await expect(spClient.renewMandate(renew)).rejects.toMatchObject({ code: 'automation' });
    expect(await spClient.changeMandate('a', {}, {})).toEqual({ ok: false, code: 'automation' });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('a normal browser still sends the request', async () => {
    setWebdriver(false);
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ authorizationId: 'x' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await spClient.signMandate(give).catch(() => {});
    expect(fetchSpy).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('shows the existing refusal words on every screen', () => {
    expect(giveErrorText({ code: 'automation' })).toBe(AUTOMATION_REFUSAL);
    expect(changeErrorText({ code: 'automation' })).toBe(AUTOMATION_REFUSAL);
  });
});
