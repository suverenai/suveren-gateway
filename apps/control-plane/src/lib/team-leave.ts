/**
 * A member leaves the team by themselves (team approval S2, hap-core `buildLeave` / `verifyLeave`), on this computer.
 *
 * The leave is signed by this computer's device key and nothing else: hap-core says a leave only removes power, so it needs no
 * touch and a check may not even be given. The Authority Server ends the membership at once and carries the leave to every
 * reader; each gateway applies it on its own before the admin signs the next list (the shared walk, `team-trust-walk`).
 *
 * Only a team with a signed member list uses this. A team without one keeps the Authority Server's own leave (the page asks this
 * route first and falls back on `no_list`). The admin cannot leave: the team is handed over first.
 */
import { randomBytes } from 'node:crypto';
import { deviceKeys } from './device-keys-lazy';
import { asErrorCode } from './device-as-client';
import { loadDeviceSigningKey } from './e2e-key-manager';
import { JoinRefusal, type TeamJoin } from './team-join';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const refuse = (code: string, status = 422, extra?: Record<string, unknown>): never => { throw new JoinRefusal(code, status, extra); };

export class TeamLeave {
  private readonly now: () => number;
  constructor(private readonly join: TeamJoin, now?: () => number) {
    this.now = now ?? (() => Math.floor(Date.now() / 1000));
  }

  active(): boolean { return this.join.active(); }

  /** Sign and post this person's own leave. `no_list`: the team has no signed list (use the Authority Server's own leave). */
  async leave(teamIdIn: unknown): Promise<{ left: true; listVersion: number }> {
    const teamId = this.join.teamId(teamIdIn);
    const dk = await deviceKeys();
    const s = await this.join.session();
    // What the Authority Server says about the head: a member reads the head and the admin's DID (never more). The leave names a version
    // not above the head; readers judge the leave themselves, so this number is not trusted by anyone.
    const o = await this.join.call(s, 'GET', `/api/teams/${encodeURIComponent(teamId)}/offers`);
    if (o.status === 403 || o.status === 404) return refuse('team_unknown', o.status);
    if (o.status !== 200 || !isObj(o.body)) return refuse('as_answer_invalid', 502);
    const head = o.body.head;
    if (!isObj(head) || !Number.isSafeInteger(head.version) || (head.version as number) < 1) return refuse('no_list', 409);
    if (o.body.admin_did === s.stored.rootDid) return refuse('admin_cannot_leave', 409);
    const leave = dk.buildLeave({
      member_did: s.stored.rootDid, team_id: teamId, list_version: head.version as number,
      key_id: s.stored.keyId, chain_seq: s.own.head.seq, chain_head: s.own.head.hash,
      created_at: this.now(), nonce: dk.b64uEncode(randomBytes(16)),
    });
    const signing = loadDeviceSigningKey(this.join.d.vault);
    if (!signing || (await dk.keyIdOf(signing.publicKey)) !== s.stored.keyId) return refuse('key_mismatch');
    const sig = await dk.signObject(leave, signing.privateSeed);
    const path = `/api/teams/${encodeURIComponent(teamId)}/leave`;
    let r = await this.join.call(s, 'POST', path, { leave, sig });
    if (r.status === 409 && asErrorCode(r.body) === 'CHAIN_HEAD_MOVED') r = await this.join.call(s, 'POST', path, { leave, sig });
    if (r.status !== 200 && r.status !== 201) return refuse(asErrorCode(r.body) ?? 'leave_refused', r.status === 409 ? 409 : 422);
    return { left: true, listVersion: head.version as number };
  }
}
