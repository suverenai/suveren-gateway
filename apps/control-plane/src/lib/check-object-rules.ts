/**
 * What a check may be given for, and the words for it: the rules the Touch ID helper applies before it signs (mirror of
 * packages/unlock-helper macos/Sources/UnlockCore/Reason.swift and its Node reference test/fake-helper.mjs `reasonFor`), run in
 * Node for the password check key (lib/password-check.ts), which has no helper in front of it. Only objects of a known kind
 * are signed; a member list after version 1 must name the list it follows (`previous`, checked by hash) and may differ from it
 * only in ONE way the helper can describe (add one, remove one, replace one, re-sign, a plain hand-over). Everything else is
 * refused with `bad_request` before anything is signed.
 */

import { createHash } from 'node:crypto';

export class CheckObjectRefusal extends Error {
  readonly code = 'bad_request';
  constructor(message: string) { super(message); this.name = 'CheckObjectRefusal'; }
}

const no = (m: string): never => { throw new CheckObjectRefusal(m); };
const keysOf = (o: Record<string, unknown>): string => Object.keys(o).sort().join(',');
const sorted = (a: string[]): string => [...a].sort().join(',');

const CHANGE_MEMBERS = sorted(['request_id', 'kind', 'name', 'change_hash', 'gateway_key_id', 'expires_at']);
const SWITCH_MEMBERS = sorted(['typ', 'v', 'action', 'nonce', 'issued_at']);
const CANCEL_MEMBERS = sorted(['typ', 'v', 'aud', 'root_did', 'key_id', 'request_id', 'chain_seq', 'chain_head', 'issued_at']);
const PASSKEY_MEMBERS = sorted(['typ', 'v', 'root_did', 'key_id', 'chain_seq', 'chain_head', 'request_id', 'cred_id', 'rp_id', 'issued_at']);
const GRANT_FIXED = ['typ', 'v', 'op', 'owner_did', 'key_id', 'chain_seq', 'chain_head', 'mandate_id', 'mandate_version', 'granted_at', 'nonce'];
const PROPOSAL_APPROVE_MEMBERS = sorted(['typ', 'v', 'proposal_id', 'content_hash', 'area', 'action', 'nonce', 'issued_at']);
const APPROVE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const ANCHOR_MEMBERS = sorted(['typ', 'v', 'member_did', 'team_id', 'admin_did', 'version', 'prev', 'key_id', 'chain_seq', 'chain_head', 'created_at', 'nonce']);
const LIST_MEMBERS = sorted(['typ', 'v', 'team_id', 'version', 'prev', 'admin_did', 'members', 'handover', 'key_id', 'chain_seq', 'chain_head', 'created_at', 'nonce']);
const CODE_RE = /^[0-9]{4}( [0-9]{4}){5}$/;
const quoted = (x: string): string => `"${x.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

type Obj = Record<string, any>;
interface Member { did: string; name: string; code: string }

function parse(bytes: Uint8Array, what: string): Obj {
  let o: unknown;
  try { o = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return no(`${what} is not a JSON object.`); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return no(`${what} is not a JSON object.`);
  return o as Obj;
}

/** What one check over `bytes` is for, in the helper's words; throws {@link CheckObjectRefusal} for anything the helper would refuse. */
export function checkReasonFor(bytes: Uint8Array, focus?: string, previous?: Uint8Array): string {
  const o = parse(bytes, 'object');
  const label = (): string => { const l = o.device?.label; return typeof l === 'string' ? l : no('chain entry has no device label.'); };
  let text: string;
  if (o.typ === 'suveren-chain-entry') {
    switch (o.op) {
      case 'genesis': text = `set up the device ${quoted(label())} with its own key`; break;
      case 'add': text = `add the device ${quoted(label())}`; break;
      case 'reset': text = `replace every device with ${quoted(label())}`; break;
      case 'remove': text = 'remove a device'; break;
      case 'set': text = o.check == null ? 'remove the check key of a device' : 'give a device a check key'; break;
      case 'rotate-root': text = 'replace the recovery code'; break;
      default: return no('chain entry has an unknown op.');
    }
  } else if (keysOf(o) === CHANGE_MEMBERS && (o.kind === 'replace' || o.kind === 'remove') && typeof o.name === 'string' && o.name) {
    text = `${o.kind === 'replace' ? 'replace' : 'remove'} the login of ${quoted(o.name)}`;
  } else if (o.typ === 'suveren-platform-unlock' && keysOf(o) === SWITCH_MEMBERS && (o.action === 'enable' || o.action === 'disable')) {
    text = o.action === 'enable' ? 'turn on Touch ID unlock for Suveren' : 'turn off Touch ID unlock for Suveren';
  } else if (o.typ === 'suveren-identity-cancel' && keysOf(o) === CANCEL_MEMBERS) {
    text = 'cancel the request for a new identity';
  } else if (o.typ === 'suveren-passkey-register' && keysOf(o) === PASSKEY_MEMBERS) {
    text = 'add a passkey for your Suveren dashboard';
  } else if (o.typ === 'suveren-proposal-approve' && keysOf(o) === PROPOSAL_APPROVE_MEMBERS) {
    // The area and the action are the gateway's own words (the mandate's profile name, the action type), plain characters only.
    if (typeof o.area !== 'string' || typeof o.action !== 'string' || !APPROVE_NAME.test(o.area) || !APPROVE_NAME.test(o.action)) return no('approval names are not plain.');
    text = `approve one ${quoted(o.action)} action in ${quoted(o.area)}`;
  } else if (o.typ === 'suveren-team-anchor' && keysOf(o) === ANCHOR_MEMBERS) {
    text = o.admin_did === null ? 'stop trusting the admin of a team' : "confirm your team's admin";
  } else if (o.typ === 'suveren-team-members' && keysOf(o) === LIST_MEMBERS) {
    if (previous !== undefined) return finish(memberListChange(bytes, o, previous, focus));
    if (o.version !== 1 || o.prev !== null) return no('a member list after version 1 needs `previous`.');
    if (!Array.isArray(o.members) || o.members.length !== 1 || o.members[0]?.did !== o.admin_did) return no('version 1 lists the admin alone.');
    // Team approval S1, approved 2026-12-23: names nobody; the team's name is not in the signed object.
    text = 'start the member list of your team';
  } else if (o.typ === 'suveren-mandate-grant' && GRANT_FIXED.every(k => k in o) && typeof o.profile_id === 'string' && o.profile_id && (o.op === 'grant' || o.op === 'change')) {
    text = `${o.op === 'grant' ? 'grant' : 'change'} the mandate for ${quoted(grantAreaName(o.profile_id))}`;
  } else {
    return no('object is of a kind that has no check text.');
  }
  return finish(text);
}

/** The area a profile id names, derived from the id (text round 2026-12-31, item 78; the helpers' `areaName`): the raw name must be plain ASCII before any case change; anything else keeps the whole id. */
export function grantAreaName(profileId: string): string {
  const seg = profileId.slice(profileId.lastIndexOf('/') + 1);
  const raw = seg.includes('@') ? seg.slice(0, seg.indexOf('@')) : seg;
  if (!APPROVE_NAME.test(raw)) return profileId;
  return /^[a-z]/.test(raw) ? String.fromCharCode(raw.charCodeAt(0) - 32) + raw.slice(1) : raw;
}

function finish(text: string): string {
  const n = Array.from(text).length;
  if (n < 1 || n > 120 || text.normalize('NFC') !== text || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return no('prompt text is not acceptable.');
  return text;
}

function listMembers(o: Obj): Member[] {
  if (!Array.isArray(o.members) || o.members.length === 0) return no('a member list has no members.');
  const out = o.members.map((m: Obj) => {
    if (!m || typeof m.did !== 'string' || typeof m.name !== 'string' || !m.name || typeof m.code !== 'string' || !CODE_RE.test(m.code)) return no('a member of the list is malformed.');
    return m as Member;
  });
  if (new Set(out.map((m: Member) => m.did)).size !== out.length) return no('a member list names a member twice.');
  return out;
}

/** The difference between `previous` (signed bytes of the list before) and this list, as ONE describable change. */
function memberListChange(_bytes: Uint8Array, o: Obj, previous: Uint8Array, focus?: string): string {
  const p = parse(previous, 'previous');
  if (p.typ !== 'suveren-team-members' || keysOf(p) !== LIST_MEMBERS) return no('previous is not a member list.');
  if (o.prev !== 'sha256:' + createHash('sha256').update(previous).digest('hex')) return no('previous is not the list this one follows.');
  if (o.team_id !== p.team_id || !Number.isInteger(o.version) || o.version !== p.version + 1) return no('previous is not the version before this list.');
  const now = listMembers(o), before = listMembers(p);
  const nowBy = new Map(now.map(m => [m.did, m])), beforeBy = new Map(before.map(m => [m.did, m]));
  if (!nowBy.has(o.admin_did) || !beforeBy.has(p.admin_did)) return no('the admin is not a member.');
  const added = now.filter(m => !beforeBy.has(m.did)), removed = before.filter(m => !nowBy.has(m.did));
  for (const m of now) { const b = beforeBy.get(m.did); if (b && (b.name !== m.name || b.code !== m.code)) return no("a member's entry changed."); }
  const hasHandover = o.handover !== null && o.handover !== undefined;
  if (o.admin_did !== p.admin_did) {
    if (added.length || removed.length || !hasHandover || o.handover.admin_did !== p.admin_did) return no('this change of admin is not a plain hand-over.');
    return `hand the team over to ${quoted(nowBy.get(o.admin_did)!.name)}`;
  }
  if (hasHandover) return no('a list with the same admin carries no hand-over.');
  if (typeof focus === 'string' && added.length && !added.some(m => m.did === focus)) return no('focus is not the added member.');
  if (added.length === 0 && removed.length === 0) return 'sign the team list again';
  if (added.length === 1 && removed.length === 0) return `add ${quoted(added[0].name)} to your team (code ${added[0].code})`;
  if (added.length === 0 && removed.length === 1) {
    if (removed[0].did === p.admin_did) return no('the admin cannot be removed.');
    return `remove ${quoted(removed[0].name)} from your team (code ${removed[0].code.split(' ').slice(0, 4).join(' ')})`;
  }
  if (added.length === 1 && removed.length === 1) {
    if (removed[0].did === p.admin_did) return no('the admin cannot be replaced.');
    return `new identity for ${quoted(added[0].name)}, code ${added[0].code}`;
  }
  return no('this change of the list is not one the check describes.');
}
