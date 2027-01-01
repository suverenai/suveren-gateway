/**
 * Who reads the gateway page, for the ending of a message (packages/approval-card/src/lib/tell-admin.ts).
 *
 * What counts: the signed-in state this page holds (alone or in a team, and the role the Authority Server reports: it only decides whether
 * an ending is added, never which person is named) and, for the name, ONLY what this gateway verified: the team's member list the admin
 * signed (control plane `GET /api/mandate/team-trust`: `adminName`, `self`). Where no verified name is held the ending is "your team admin".
 *
 * Pure: no React, no network.
 */
import type { Reader } from '@suveren/approval-card/lib/tell-admin';

/** The gateway's verified view of the team (`GET /api/mandate/team-trust`), or null when it cannot say (device keys off, locked, offline). */
export interface VerifiedTeamView {
  state?: string;
  self?: string;
  adminName?: string;
}

export function readerFromSession(s: { signedIn: boolean; team: boolean; role?: string | null; trust: VerifiedTeamView | null }): Reader {
  if (!s.signedIn) return { kind: 'unknown' };
  if (!s.team) return { kind: 'personal' };
  const t = s.trust;
  if (t?.state === 'verified' && t.self === 'admin') return { kind: 'admin' };
  if (t?.state === 'verified' && t.self === 'member') return { kind: 'member', ...(t.adminName ? { adminName: t.adminName } : {}) };
  // A team this gateway holds no verified list for: the Authority Server's role only says whether to add an ending.
  return s.role === 'admin' ? { kind: 'admin' } : { kind: 'member' };
}
