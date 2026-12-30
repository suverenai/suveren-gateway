#!/usr/bin/env node
/**
 * Dependency audit gate — fails on any high or critical advisory in what users
 * install that is not on the written exception list.
 *
 * Two lockfiles are checked, because the gateway installs two dependency trees:
 *  1. the pnpm workspace, production dependencies (`pnpm audit --prod`);
 *  2. the connectors, content/connector-locks/package-lock.json, which the
 *     gateway installs at runtime with `npm ci --ignore-scripts`
 *     (`npm audit --package-lock-only --omit=dev`, no install needed).
 * Until 1.0 only the first was checked, so a high advisory in a connector's
 * dependency (zod 3.25.76, GHSA-mrhx-c7xc-m3w5) passed CI while users got it.
 *
 * Not seen by either audit: a dependency a connector BUNDLED into its own built
 * file (no entry in the lock). linkedin-mcp and mcp-remote bundle zod this way.
 *
 * Until 0.19.x nothing ran an audit (installs even passed --no-audit), and
 * 1 critical + 23 high findings built up unnoticed. This runs on every push,
 * every pull request, and weekly (new advisories appear without code changes).
 *
 * Exceptions live in .github/audit-allowlist.json, one entry per advisory:
 *   { "ghsa": "GHSA-…", "package": "…", "reason": "why it is not reachable",
 *     "reviewBy": "YYYY-MM-DD" }
 * One list for both trees. An entry past its reviewBy date fails the check —
 * exceptions are re-looked at, not forgotten. An entry that matches nothing in
 * either tree is reported so it can be removed.
 *
 * Fails closed: if an audit itself cannot run (registry down, bad output),
 * the check fails rather than passing silently.
 *
 * Run: node scripts/audit-check.mjs   (from the repo root)
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONNECTOR_LOCKS = join(root, 'content', 'connector-locks');
const BLOCKING = new Set(['high', 'critical']);

const allowlist = JSON.parse(readFileSync(join(root, '.github', 'audit-allowlist.json'), 'utf8'));
const today = new Date().toISOString().slice(0, 10);

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === 'win32',
    });
  } catch (err) {
    // Both audits exit non-zero whenever they find anything — the JSON is still on stdout.
    return err.stdout;
  }
}

function parse(raw, what) {
  try {
    return JSON.parse(raw);
  } catch {
    console.error(`audit-check: ${what} did not return JSON — failing closed.\n` + String(raw).slice(0, 2000));
    process.exit(1);
  }
}

/** One finding: { tree, severity, module, ghsa, title, url }. */
function pnpmWorkspace() {
  const report = parse(run('pnpm', ['audit', '--prod', '--json'], root), 'pnpm audit');
  if (!report.advisories) {
    console.error('audit-check: no advisories field in pnpm audit output — failing closed.\n' + JSON.stringify(report).slice(0, 2000));
    process.exit(1);
  }
  return Object.values(report.advisories).map((a) => ({
    tree: 'workspace',
    severity: a.severity,
    module: a.module_name,
    ghsa: a.github_advisory_id,
    title: a.title,
    url: a.url,
  }));
}

function connectorLock() {
  const report = parse(
    run('npm', ['audit', '--package-lock-only', '--omit=dev', '--json'], CONNECTOR_LOCKS),
    'npm audit (content/connector-locks)',
  );
  if (report.error || !report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    console.error('audit-check: npm audit on content/connector-locks gave no vulnerabilities field — failing closed.\n' + JSON.stringify(report).slice(0, 2000));
    process.exit(1);
  }
  // npm lists every package on the path to an advisory; only the `via` entries that are objects are
  // advisories (strings name the dependency it came through). One finding per advisory and package.
  const found = new Map();
  for (const v of Object.values(report.vulnerabilities)) {
    for (const via of v.via ?? []) {
      if (!via || typeof via !== 'object') continue;
      const ghsa = String(via.url ?? '').match(/GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/)?.[0];
      if (!ghsa) {
        console.error('audit-check: npm audit advisory without a GHSA id — failing closed.\n' + JSON.stringify(via).slice(0, 2000));
        process.exit(1);
      }
      found.set(`${ghsa} ${via.name}`, {
        tree: 'connectors',
        severity: via.severity,
        module: via.name,
        ghsa,
        title: via.title,
        url: via.url,
      });
    }
  }
  return [...found.values()];
}

const findings = [...pnpmWorkspace(), ...connectorLock()];
const allowed = new Map(allowlist.map((e) => [e.ghsa, e]));
const problems = [];

for (const a of findings) {
  if (!BLOCKING.has(a.severity)) continue;
  const entry = allowed.get(a.ghsa);
  const label = `[${a.tree}] ${a.severity} ${a.module} ${a.ghsa} — ${a.title}\n    ${a.url}`;
  if (!entry) {
    problems.push(`not on the exception list: ${label}`);
  } else if (entry.reviewBy < today) {
    problems.push(`exception expired on ${entry.reviewBy} (review it): ${label}`);
  } else {
    console.log(`allowed until ${entry.reviewBy}: [${a.tree}] ${a.severity} ${a.module} ${a.ghsa} — ${entry.reason}`);
  }
}

const seen = new Set(findings.map((a) => a.ghsa));
for (const e of allowlist) {
  if (!seen.has(e.ghsa)) console.log(`no longer needed — remove from the exception list: ${e.ghsa} (${e.package})`);
}

for (const tree of ['workspace', 'connectors']) {
  const counts = findings
    .filter((a) => a.tree === tree)
    .reduce((m, a) => ((m[a.severity] = (m[a.severity] ?? 0) + 1), m), {});
  const what = tree === 'workspace' ? 'workspace production dependencies' : 'connector lock (content/connector-locks)';
  console.log(`advisories in ${what}: ${JSON.stringify(counts)}`);
}

if (problems.length) {
  console.error(`\naudit-check FAILED — ${problems.length} high/critical finding(s):\n- ${problems.join('\n- ')}`);
  console.error('\nFix by updating the dependency (for [connectors]: a connector release, then its pin in content/integrations/ and `node scripts/connector-locks.mjs`). Only if it cannot be fixed and is shown not reachable, add it to .github/audit-allowlist.json with a reason and a reviewBy date.');
  process.exit(1);
}
console.log('audit-check passed.');
