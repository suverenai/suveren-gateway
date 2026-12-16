/**
 * A gateway locked to one team by IT policy (`Team`) checks the account's team when a device-key session is established,
 * not only on the 5-minute periodic check (lib/managed-team.ts): on Connect and on unlock after a restart. Real routers, vault
 * and wrong-team lock; the Authority Server is StubAs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { StubAs } from '../../__tests__/helpers/stub-as';
import { bootGateway, call, sessionHeaders, type GatewayRig } from '../../__tests__/helpers/device-rig';

const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => { for (const o of open.splice(0).reverse()) await o.close(); });

const until = async (fn: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('timed out waiting');
};
const groupsCalls = (as: StubAs) => as.requests.filter(r => r.path === '/api/groups/me').length;

describe('Connect on a managed gateway', () => {
  /** Connect through the stub's browser step and finish the set-up, for a gateway locked to `team-1`. */
  async function connect(accountTeam: string | null, opts: { groupsFail?: boolean } = {}) {
    const as = await new StubAs().listen();
    open.push(as);
    as.groupsMeId = accountTeam;
    as.groupsMeFails = opts.groupsFail ?? false;
    as.connectAuthorizeRefuses = false;
    const gw = await bootGateway({ as, managedTeam: 'team-1' });
    open.push(gw);
    const h = sessionHeaders(await gw.unlock());
    const post = (path: string, body: unknown = {}) => call(gw.port, 'POST', path, { headers: h, body });
    const start = await post('/auth/device/setup/start');
    const c = await post('/auth/device/setup/connect', { setupId: start.body.setupId });
    const u = new URL(String(c.body.authorizeUrl));
    const back = new URL(as.authorize({ port: u.searchParams.get('port')!, state: u.searchParams.get('state')!, code_challenge: u.searchParams.get('code_challenge')! })!);
    expect((await call(gw.port, 'GET', back.pathname + back.search)).status).toBe(200);
    const fin = await post('/auth/device/setup/finish', { setupId: start.body.setupId });
    return { as, gw, fin };
  }

  it('an account in the team is signed in, and the team was read at once', async () => {
    const { as, gw, fin } = await connect('team-1');
    expect(fin.body).toMatchObject({ signedIn: true });
    expect(groupsCalls(as)).toBe(1);
    expect(gw.vault.isUnlocked()).toBe(true);
    expect(gw.vault.getSpCookie()).toMatch(/^Bearer /);
  });

  it('an account in another team is refused at Connect: nothing is kept and the gateway is locked', async () => {
    const { gw, fin } = await connect('team-2');
    expect(fin.body).toMatchObject({ signedIn: false, signinCode: 'establish_failed' });
    expect(gw.vault.getSpCookie()).toBeNull();
    expect(gw.configured).toEqual([]);
    expect(gw.vault.isUnlocked()).toBe(false);
  });

  it('a Personal account is refused at Connect', async () => {
    const { gw, fin } = await connect(null);
    expect(fin.body).toMatchObject({ signedIn: false, signinCode: 'establish_failed' });
    expect(gw.vault.getSpCookie()).toBeNull();
  });

  it('a team that cannot be read refuses the sign-in (fail closed), without locking over it', async () => {
    const { gw, fin } = await connect('team-1', { groupsFail: true });
    expect(fin.body).toMatchObject({ signedIn: false, signinCode: 'establish_failed' });
    expect(gw.vault.getSpCookie()).toBeNull();
    expect(gw.configured).toEqual([]);
  });
});

describe('unlock on a managed gateway', () => {
  /** A gateway set up without a policy, restarted with the policy `Team: team-1`. */
  async function restarted(accountTeam: string | null, opts: { groupsFail?: boolean } = {}) {
    const clock = { t: Math.floor(Date.now() / 1000) };
    const as = await new StubAs({ now: () => clock.t }).listen();
    open.push(as);
    const first = await bootGateway({ as, clock });
    const h = sessionHeaders(await first.unlock());
    const start = await call(first.port, 'POST', '/auth/device/setup/start', { headers: h, body: {} });
    const fin = await call(first.port, 'POST', '/auth/device/setup/finish', { headers: h, body: { setupId: start.body.setupId, enrolmentCode: as.issueEnrolmentCode() } });
    expect(fin.status).toBe(200);
    await first.settled();
    const dir = first.dir;
    await first.close();
    as.groupsMeId = accountTeam;
    as.groupsMeFails = opts.groupsFail ?? false;
    const gw: GatewayRig = await bootGateway({ as, dir, fresh: false, clock, managedTeam: 'team-1' });
    open.push(gw);
    return { as, gw };
  }

  it('an account still in the team is signed in after unlock', async () => {
    const { as, gw } = await restarted('team-1');
    await gw.unlock();
    await until(() => gw.vault.getSpCookie() !== null);
    expect(groupsCalls(as)).toBe(1);
    expect(gw.vault.isUnlocked()).toBe(true);
  });

  it('an account that is no longer in the team is locked out at once, not after the next periodic check', async () => {
    const { as, gw } = await restarted('team-2');
    await gw.unlock();
    await until(() => !gw.vault.isUnlocked());
    expect(gw.vault.getSpCookie()).toBeNull();
    expect(gw.configured).toEqual([]);
    expect(groupsCalls(as)).toBe(1);
  });

  it('a team that cannot be read gives no session after unlock', async () => {
    const { as, gw } = await restarted('team-1', { groupsFail: true });
    await gw.unlock();
    await until(() => groupsCalls(as) >= 1);
    await new Promise(r => setTimeout(r, 100));
    expect(gw.vault.getSpCookie()).toBeNull();
    expect(gw.configured).toEqual([]);
  });
});
