#!/usr/bin/env node
/**
 * Golden rule check: gateway code never names a shipped connector, tool, profile or bound field.
 *
 * What the gateway does for a connector comes only from the manifest (content/integrations/*.json) and the profile
 * (hap-profiles). A name written into code means a rule that lives in the wrong place. This scans the gateway's
 * source (the src and bin folders of apps and packages, bundle and scripts; not tests, not content) for those names and
 * fails on any hit that is not in scripts/name-scan-allowlist.json.
 *
 * The name list is built from the files, never by hand:
 *   - from the manifests: connector id, profile id, command, and every tool named in toolGating;
 *   - from hap-profiles: profile id (folder) and every field of the bounds, context and execution-context schemas.
 *
 *   node scripts/name-scan.mjs              scan; exit 1 on a hit that is not allowed
 *   node scripts/name-scan.mjs --update     rewrite the allowlist from what is found now (review the diff!)
 *   HAP_PROFILES_SRC=<dir>                  where hap-profiles is (default ../hap-profiles, then .hap-profiles)
 *
 * The allowlist records, per file and name, how many hits exist today. Existing hits are NOT fixed by this check;
 * they are listed so that no NEW one can be added. Lines that are comments are not counted.
 */
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = join(ROOT, 'scripts', 'name-scan-allowlist.json');
const MIN_LENGTH = 3; // crm, erp are connector ids
const GENERIC = join(ROOT, 'scripts', 'name-scan-generic-words.json');

export function profilesDir() {
  const candidates = [process.env.HAP_PROFILES_SRC, join(ROOT, '..', 'hap-profiles'), join(ROOT, '.hap-profiles')].filter(Boolean);
  return candidates.find((d) => existsSync(join(d, 'index.json')) || existsSync(join(d, 'calendar')));
}

/**
 * A name that is also an ordinary English word or a JSON-schema / JavaScript term says nothing when it shows up in code
 * ("value", "profile", "email", "files", "type"); matching it only buries the real hits. scripts/name-scan-generic-words.json
 * lists them, reviewed by hand and never grown to get a build through: a connector id, tool or field that is its own name
 * (crm, erp, send_message, booking_daily_max) is never on it.
 */
function dropGeneric(names) {
  const file = JSON.parse(readFileSync(GENERIC, 'utf8'));
  const generic = new Set(file.words.map((w) => w.toLowerCase()));
  const quoted = new Set((file.quotedOnly ?? []).map((w) => w.toLowerCase()));
  for (const n of [...names.keys()]) if (generic.has(n.toLowerCase())) names.delete(n);
  // The names that are also ordinary words are matched only as a quoted string.
  names.quotedOnly = new Set([...names.keys()].filter((n) => quoted.has(n.toLowerCase())));
  return names;
}

/** name -> where it came from */
export function buildNames() {
  const names = new Map();
  const add = (n, from) => { if (typeof n === 'string' && n.length >= MIN_LENGTH && !names.has(n)) names.set(n, from); };
  const mdir = join(ROOT, 'content', 'integrations');
  for (const f of readdirSync(mdir).filter((n) => n.endsWith('.json') && n !== 'index.json')) {
    const m = JSON.parse(readFileSync(join(mdir, f), 'utf8'));
    add(m.id, `manifest ${f}`); add(m.profile, `manifest ${f}`); add(m.mcp?.command, `manifest ${f}`);
    for (const [t, o] of Object.entries(m.toolGating?.overrides ?? {})) {
      add(t, `manifest ${f} tool`);
      // Argument names the manifest declares for this tool: what the gateway reads from a call.
      const arg = (n) => add(n, `manifest ${f} argument of ${t}`);
      for (const k of Object.keys(o.executionMapping ?? {})) arg(k);
      for (const k of Object.keys(o.approvalView ?? {})) arg(k);
      for (const k of Object.keys(o.preview?.args ?? {})) arg(k);
      for (const v of Object.values(o.preview?.args ?? {})) arg(v);
      for (const v of Object.values(o.message ?? {})) arg(v);
      for (const v of Object.values(o.contextKeys ?? {})) arg(v);
      for (const v of [...(o.sealedOnlyArgs ?? []), ...(o.insertFields ?? []), ...(o.nonContentArgs ?? [])]) arg(v);
      for (const v of [o.attachmentsArg, o.sourceFromArg?.arg, o.display?.aiText]) arg(v);
      // Arguments the manifest blocks, defaults, injects (connector side names, then the execution fields they come from) or completes.
      for (const v of o.blockedArgs ?? []) arg(v);
      for (const k of Object.keys(o.argDefaults ?? {})) arg(k);
      for (const [k, v] of Object.entries(o.injectArgs ?? {})) { arg(k); arg(v); }
      for (const v of o.completeArgs?.args ?? []) arg(v);
      for (const [k, v] of Object.entries(o.completeArgs?.readArgs ?? {})) { arg(k); arg(v); }
      arg(o.completeArgs?.tool);
    }
  }
  const pdir = profilesDir();
  if (!pdir) return { names: dropGeneric(names), profiles: false };
  for (const d of readdirSync(pdir)) {
    const dir = join(pdir, d);
    if (!statSync(dir).isDirectory() || d.startsWith('.') || d === 'temp') continue;
    add(d, `profile ${d}`);
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.profile.json'))) {
      const p = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      for (const schema of ['boundsSchema', 'contextSchema', 'scopeSchema', 'executionContextSchema']) {
        const fields = p[schema]?.fields ?? p[schema];
        if (fields && typeof fields === 'object') for (const k of Object.keys(fields)) add(k, `profile ${d} ${schema}`);
      }
    }
  }
  return { names: dropGeneric(names), profiles: true };
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'test', 'tests', '__tests__', '.git', 'fixtures', 'content', 'e2e', 'macos']);
function* sourceFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* sourceFiles(join(dir, e.name)); continue; }
    if (/\.(ts|tsx|js|mjs|mts)$/.test(e.name) && !/\.test\.|\.d\.m?ts$|\.spec\./.test(e.name)) yield join(dir, e.name);
  }
}
function roots() {
  const r = [join(ROOT, 'bundle'), join(ROOT, 'scripts')];
  for (const group of ['apps', 'packages']) {
    for (const d of readdirSync(join(ROOT, group))) for (const sub of ['src', 'bin']) { const p = join(ROOT, group, d, sub); if (existsSync(p)) r.push(p); }
  }
  return r;
}

export function scan(names) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quotedOnly = names.quotedOnly ?? new Set();
  const plain = [...names.keys()].filter((n) => !quotedOnly.has(n));
  const re = new RegExp(`(?<![\\w-])(${plain.sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\w-])`, 'g');
  // 'calendar', "calendar" or `calendar`: the whole string literal, nothing else in it.
  const reQuoted = quotedOnly.size ? new RegExp(`(['"\`])(${[...quotedOnly].map(esc).join('|')})\\1`, 'g') : null;
  const found = {}; // file -> name -> count
  for (const root of roots()) {
    for (const file of sourceFiles(root)) {
      const rel = relative(ROOT, file);
      if (rel === 'scripts/name-scan.mjs') continue;
      let inBlock = false;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const t = line.trim();
        if (inBlock) { if (t.includes('*/')) inBlock = false; continue; }
        if (t.startsWith('/*')) { if (!t.includes('*/')) inBlock = true; continue; }
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('#')) continue;
        const code = line.replace(/\s\/\/.*$/, '');
        for (const m of code.matchAll(re)) {
          found[rel] ??= {}; found[rel][m[1]] = (found[rel][m[1]] ?? 0) + 1;
        }
        if (reQuoted) for (const m of code.matchAll(reQuoted)) {
          found[rel] ??= {}; found[rel][m[2]] = (found[rel][m[2]] ?? 0) + 1;
        }
      }
    }
  }
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { names, profiles } = buildNames();
  if (!profiles) {
    console.error('[name-scan] hap-profiles not found (set HAP_PROFILES_SRC). Profile names cannot be checked.');
    if (process.argv.includes('--require-profiles')) process.exit(1);
  }
  const found = scan(names);
  if (process.argv.includes('--update')) {
    const doc = {
      _comment: 'Hits of shipped connector, tool, profile and field names in gateway source that existed when scripts/name-scan.mjs was added. They are NOT approved: they are known, and listed so no new one is added. Shrink this file; never grow it to get a build through.',
      hits: Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)).map(([f, ns]) => [f, Object.fromEntries(Object.entries(ns).sort(([a], [b]) => a.localeCompare(b)))])),
    };
    writeFileSync(ALLOWLIST, JSON.stringify(doc, null, 2) + '\n');
    console.log(`[name-scan] allowlist written: ${Object.keys(found).length} files, ${Object.values(found).reduce((n, ns) => n + Object.keys(ns).length, 0)} file/name pairs, ${Object.values(found).reduce((n, ns) => n + Object.values(ns).reduce((a, b) => a + b, 0), 0)} hits; ${names.size} names scanned`);
    process.exit(0);
  }
  const allowed = existsSync(ALLOWLIST) ? JSON.parse(readFileSync(ALLOWLIST, 'utf8')).hits : {};
  const fresh = [];
  for (const [file, ns] of Object.entries(found)) for (const [name, count] of Object.entries(ns)) {
    const was = allowed[file]?.[name] ?? 0;
    if (count > was) fresh.push(`${file}: "${name}" ×${count - was} new (${names.get(name)})`);
  }
  if (fresh.length) {
    console.error(`[name-scan] ${fresh.length} new hit(s). Gateway code must not name a shipped connector, tool, profile or field; read it from the manifest or profile instead.`);
    for (const f of fresh) console.error('  ' + f);
    process.exit(1);
  }
  console.log(`[name-scan] ok — ${names.size} names, no new hit${profiles ? '' : ' (profiles not checked)'}`);
}
