/**
 * B1 (review finding 1): every change route of the control plane is either refused by the version gate or named here as one that
 * may run while the Authority Server's versions are unconfirmed. Read from the source the way the app mounts it (index.ts and
 * routes/device-keys-mount.ts: `app.use('<prefix>', …, createXRouter(…))`, each router's own `router.post('…')` / `api.post('…')`
 * under its `router.use('<sub>', api)`), so a new route cannot be missed silently: it fails here until it is classified.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { grantsAuthority } from '../lib/as-versions-gate';

const SRC = join(__dirname, '..');

function changeRoutes(): string[] {
  const importOf = new Map<string, string>();
  const mounts: Array<{ prefix: string; fn: string } | { method: string; path: string }> = [];
  for (const f of ['index.ts', 'routes/device-keys-mount.ts']) {
    const t = readFileSync(join(SRC, f), 'utf8');
    for (const m of t.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.\/[^']+)'/g)) {
      for (const n of m[1].split(',')) importOf.set(n.trim().split(/\s/)[0], join(dirname(f), m[2]));
    }
    for (const m of t.matchAll(/app\.use\(\s*(?:'([^']*)'\s*,)?[^;]*?\b(create\w+Router)\(/g)) mounts.push({ prefix: m[1] ?? '', fn: m[2] });
    for (const m of t.matchAll(/app\.(post|put|patch|delete)\(\s*'([^']+)'/g)) mounts.push({ method: m[1].toUpperCase(), path: m[2] });
  }
  const out = new Set<string>();
  for (const m of mounts) {
    if ('method' in m) { out.add(`${m.method} ${m.path}`); continue; }
    const file = importOf.get(m.fn);
    expect(file, `where ${m.fn} comes from`).toBeDefined();
    const whole = readFileSync(join(SRC, `${file}.ts`), 'utf8');
    // only the body of the function that builds this router (a file can hold several)
    const at = whole.search(new RegExp(`export function ${m.fn}\\b`));
    expect(at, `${m.fn} in ${file}`).toBeGreaterThanOrEqual(0);
    const next = whole.indexOf('\nexport ', at + 1);
    const body = whole.slice(at, next < 0 ? undefined : next);
    const sub = /router\.use\(\s*'([^']+)'\s*,\s*api\s*\)/.exec(body)?.[1] ?? '';
    for (const r of body.matchAll(/\b(router|api)\.(post|put|patch|delete)\(\s*'([^']+)'/g)) {
      out.add(`${r[2].toUpperCase()} ${(m.prefix + (r[1] === 'api' ? sub : '') + r[3]).replace(/\/$/, '')}`);
    }
  }
  return [...out].sort();
}

/** Allowed while the versions are unconfirmed, and why. Everything else must be refused by the gate. */
const ALLOWED: Record<string, string> = {
  // takes authority away
  'POST /api/mandate/revoke': 'ends a mandate',
  'DELETE /api/mandate/give-on-phone/:mandateId': 'withdraws a give offered on the phone',
  'POST /api/mandate/forget-identity': 'withdraws a confirmed identity',
  'POST /api/mandate/held-back/remove': 'removes a mandate this gateway keeps but does not use (C4); grants nothing',
  // sign-in, unlock, the person's own computer
  'POST /auth/login': 'sign-in', 'POST /auth/logout': 'sign-out', 'POST /auth/unlock': 'unlock', 'POST /auth/unlock/platform': 'unlock',
  'POST /auth/password/set': 'local password', 'POST /auth/password/change': 'local password', 'POST /auth/reset-data': 'local data',
  'POST /auth/platform/enable': 'local unlock', 'POST /auth/platform/disable': 'local unlock', 'POST /auth/platform/check-key/reset': 'local check key',
  'POST /auth/confirm': 'local confirmation', 'POST /auth/confirm/check': 'local confirmation', 'POST /auth/confirm/request': 'local confirmation',
  'POST /auth/confirm/phone': 'phone confirmation of a local change', 'DELETE /auth/confirm/phone/:id': 'withdraws it',
  'POST /auth/start/open': 'first start', 'POST /auth/start/connect': 'first start', 'POST /auth/start/password': 'first start',
  'POST /auth/device/signin': 'sign-in',
  // the identity itself (open question 2 in the B1 report): set-up, recovery, root rotation
  'POST /auth/device/setup/start': 'identity', 'POST /auth/device/setup/cancel': 'identity', 'POST /auth/device/setup/connect': 'identity', 'POST /auth/device/setup/finish': 'identity',
  'POST /auth/device/recover/start': 'identity', 'POST /auth/device/recover/finish': 'identity', 'POST /auth/device/recover/cancel': 'identity',
  'POST /auth/device/rotate-root/start': 'identity', 'POST /auth/device/rotate-root/submit': 'identity', 'POST /auth/device/rotate-root/finish': 'identity',
  'POST /auth/device/check-key/submit': 'identity', 'POST /auth/device/check-key/finish': 'identity', 'POST /auth/device/identity-reset/cancel': 'stops a reset',
  'POST /auth/device/pairing/cancel': 'stops a pairing',
  // a decision that only takes away
  'POST /device-decision/:id/:route': 'judged by route: reject and withdraw pass, approve and resolve are refused (tested below)',
  // local: connectors, credentials, settings, the AI helper, seen-markers, reports, crypto for the page
  'POST /auth/oauth/:integrationId/start-ticket': 'connector sign-in', 'POST /auth/oauth/:integrationId/disconnect': 'connector',
  'POST /ai/assist': 'AI helper', 'POST /ai/chat': 'AI helper', 'POST /ai/intent-review': 'AI helper', 'POST /ai/models': 'AI helper', 'POST /ai/test': 'AI helper',
  'PUT /ai-prompts/:kind': 'local', 'POST /autostart': 'local', 'DELETE /autostart': 'local',
  'POST /mcp/integrations': 'local connectors', 'POST /mcp/integrations/:id/activate': 'local connectors', 'DELETE /mcp/integrations/:id': 'local connectors',
  'PUT /vault/credentials/:name': 'local', 'DELETE /vault/credentials/:name': 'local', 'PUT /vault/services/:id': 'local', 'DELETE /vault/services/:id': 'local', 'POST /vault/test/:name': 'local',
  'PUT /api/gateway-settings': 'local', 'PUT /api/archived-mandates/:id': 'local view', 'DELETE /api/archived-mandates/:id': 'local view',
  'POST /api/blocked-seen': 'local', 'POST /api/tickets-seen': 'local', 'POST /api/report-seen': 'local', 'POST /api/report': 'local report', 'POST /api/report/recheck': 'local report',
  'POST /api/approved-intents': 'local', 'POST /api/encrypt-intent': 'crypto', 'POST /api/decrypt-intent': 'crypto', 'POST /api/decrypt-proposal-content': 'crypto', 'POST /api/encrypt-proposal-note': 'crypto (a reject note)',
  'PUT /integrations/:id/read-policy': 'local', 'PUT /agent-brief/context': 'local', 'POST /gate-content': 'hands a mandate\'s text to the MCP server', 'POST /resync-gates': 'reloads mandates',
  'POST /proposal-status/:id/shown-snapshot': 'local',
  // internal (the MCP server and the OS): no new authority; the mandate request below every route is refused on its own
  'POST /internal/event': 'internal', 'POST /internal/os-signal': 'internal', 'POST /internal/encrypt-content': 'internal', 'POST /internal/decrypt-content': 'internal',
  'POST /internal/rewrap-proposals': 'internal', 'POST /internal/device-pin/get': 'internal', 'POST /internal/device-pin/advance': 'internal', 'POST /internal/device-ledger/consume': 'internal',
  'POST /internal/mandate-grant/chain-seen': 'internal check', 'POST /internal/mandate-grant/owner-known': 'internal check', 'POST /internal/mandate-grant/observe': 'internal check',
  'POST /internal/mandate-grant/body': 'internal check', 'POST /internal/mandate-grant/receipt': 'internal check',
};

const sample = (route: string): [string, string] => {
  const [method, path] = route.split(' ');
  return [method, path.replace(/:[A-Za-z]+/g, 'x1')];
};

describe('every change route of the control plane is classified for the version gate', () => {
  const routes = changeRoutes();

  it('finds the routes (the scan works)', () => {
    expect(routes.length).toBeGreaterThan(80);
    expect(routes).toContain('POST /auth/device/pairing/admit/choose');
    expect(routes).toContain('POST /api/mandate/sign');
  });

  it('each one is refused by the gate, or allowed here with a reason; nothing is both', () => {
    const unclassified = routes.filter((r) => !grantsAuthority(...sample(r)) && !(r in ALLOWED));
    expect(unclassified, 'new change routes: gate them in as-versions-gate.ts or allow them here with a reason').toEqual([]);
    const both = routes.filter((r) => grantsAuthority(...sample(r)) && r in ALLOWED);
    expect(both).toEqual([]);
  });

  it('pairing a phone and approving a dashboard passkey are refused on their real paths', () => {
    for (const r of ['POST /auth/device/pairing/admit/start', 'POST /auth/device/pairing/admit/choose', 'POST /auth/device/pairing/join/start',
      'POST /auth/device/pairing/join/confirm', 'POST /auth/device/dashboard-passkeys/:requestId/approve']) {
      expect(routes, r).toContain(r);
      expect(grantsAuthority(...sample(r)), r).toBe(true);
    }
  });

  it('a decision route passes only for reject and withdraw', () => {
    expect(grantsAuthority('POST', '/device-decision/p1/approve')).toBe(true);
    expect(grantsAuthority('POST', '/device-decision/p1/resolve')).toBe(true);
    expect(grantsAuthority('POST', '/device-decision/p1/check')).toBe(true);
    expect(grantsAuthority('POST', '/device-decision/p1/reject')).toBe(false);
    expect(grantsAuthority('POST', '/device-decision/p1/withdraw')).toBe(false);
  });

  it('no allowed entry names a route that no longer exists', () => {
    expect(Object.keys(ALLOWED).filter((r) => !routes.includes(r))).toEqual([]);
  });
});
