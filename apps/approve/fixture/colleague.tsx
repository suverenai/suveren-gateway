/**
 * ?page=colleague[&case=<id>]: the REAL phone app's request screen (Home, the real drivers, the real card checks, real hap-core crypto) in
 * a real browser, over test-kit's in-memory Authority Server, for a COLLEAGUE's request (team approval, slice S3). Used by
 * e2e/colleague-card.pw.ts. The member list in the world is a TEST FIXTURE made with hap-core (slice S1 makes version 1 by button).
 */
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../ui/src/styles/tokens.css';
import '../../ui/src/styles/design-system.css';
import '../src/approve.css';
import { Home, type HomeTab } from '../src/App';
import { colleagueWorld, type ColleagueOptions } from '../src/lib/colleague-world';
import { PushControl, type PushPlatform } from '../src/lib/push';
import { bindPhoneHost, configurePhoneHost } from '../src/lib/app-host';

/** What each case changes in the world; `ok` is the plain happy path. */
const CASES: Record<string, ColleagueOptions> = {
  ok: {},
  with_computer: { withComputer: true },
  admin_me: { admin: 'me' },
  not_an_approver: { approvers: ['did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'] },
  you_not_in_team: { v2: false },
  owner_not_in_team: { admin: 'third', leave: { owner: true } },
  team_unavailable: {},
  team_anchor_missing: { anchor: false },
};

function Host({ rt }: { rt: never }) {
  const [tab, setTab] = useState<HomeTab>('requests');
  return <Home rt={rt} tab={tab} setTab={setTab} persistent={true} updated={false} onEnded={() => undefined} onRemovedSelf={() => undefined} openRequest={null} onOpened={() => undefined} />;
}

export async function bootColleague(): Promise<void> {
  const id = new URLSearchParams(location.search).get('case') ?? 'ok';
  const w = await colleagueWorld(CASES[id] ?? {});
  const { as, rt, account } = w;
  as.clock = Math.floor(Date.now() / 1000);
  for (const p of as.pending as Array<{ createdAt: number; expiresAt: number; content: { keys?: object } }>) { p.createdAt = as.clock - 60; p.expiresAt = as.clock + 86400; p.content.keys ??= {}; }
  if (id === 'team_unavailable') as.teams.delete('team-0001');
  configurePhoneHost();
  bindPhoneHost({ api: rt.api, reader: rt.reader, keys: rt.keys, ownKeyId: account.key_id, userId: rt.session.current()!.user.id, bearer: () => rt.session.bearer(), session: rt.session, accounts: rt.accounts });
  const platform: PushPlatform = { supported: () => false, permission: () => 'default', requestPermission: async () => 'default', getSubscription: async () => null, subscribe: async () => { throw new Error('no'); } };
  const push = new PushControl({ platform, api: rt.api, kv: rt.kv, now: rt.now });
  const appRt = { ...rt, push, asUrl: rt.asUrl, rpId: rt.rpId } as never;
  (window as unknown as { __colleague: unknown }).__colleague = {
    decisions: () => as.decisions.map((d) => ({ route: d.route, kind: d.decision.decision })),
    ownerName: w.names.owner,
    // What the real Authority Server does when the owner's gateway asks for the ticket of an approved proposal: `committed` → `executed`
    // in the transaction that issues the ticket (suveren-authority-server api/as/ticket, executeProposalAtomic).
    issueTicket: () => { for (const d of as.decisions) { const p = as.byId.get(d.id) as { status?: string } | undefined; if (p?.status === 'committed') p.status = 'executed'; } },
  };
  createRoot(document.getElementById('root')!).render(<StrictMode><div style={{ maxWidth: 480, margin: '0 auto' }}><Host rt={appRt} /></div></StrictMode>);
}
