#!/usr/bin/env node
// The merge queue merges on the required checks only. Those are the `ci-result: <workflow>` jobs (one per workflow,
// ruleset 30739467 on main). Each one stands for the jobs it `needs`, so a job missing from that list would gate nothing.
// This check fails when:
//   - a workflow below has no `result` job named `ci-result: <file name>` with `if: always()`;
//   - its `needs` is not exactly every other job of the workflow (except the ones listed in NOT_GATED);
//   - its pull_request trigger has a `paths` / `paths-ignore` filter (the workflow must always start, or its required
//     check never reports), or it has no merge_group trigger;
//   - any other job in any workflow uses a name starting with `ci-result:`.
// Plain text parsing of our own workflow layout (two-space indent); no YAML library in this repo.
import { readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';

const DIR = join(import.meta.dirname, '..', '.github', 'workflows');
const GATED = ['test', 'audit', 'macos-helper', 'bundle-smoke', 'autostart', 'upgrade-going-back', 'publish-windows'];
// Jobs a result job does not stand for, with the reason.
const NOT_GATED = { 'publish-windows': { release: 'runs on v* tags only and publishes; never on a pull request' } };

const errors = [];
const fail = (f, msg) => errors.push(`${f}: ${msg}`);

function section(lines, header) {
  const start = lines.findIndex((l) => l === `${header}:`);
  if (start < 0) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && !lines[i].startsWith('#')) break;
    out.push(lines[i]);
  }
  return out;
}

function jobs(lines) {
  const body = section(lines, 'jobs');
  const map = new Map();
  let cur = null;
  for (const l of body) {
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(l);
    if (m) { cur = m[1]; map.set(cur, []); continue; }
    if (cur) map.get(cur).push(l);
  }
  return map;
}

for (const file of readdirSync(DIR).filter((f) => f.endsWith('.yml')).sort()) {
  const stem = basename(file, '.yml');
  const lines = readFileSync(join(DIR, file), 'utf8').split('\n');
  const all = jobs(lines);
  for (const [id, body] of all) {
    const name = body.find((l) => /^    name:/.test(l));
    if (name && /ci-result:/.test(name) && !(GATED.includes(stem) && id === 'result')) {
      fail(file, `job "${id}" uses a ci-result name; only the workflow's own result job may`);
    }
  }
  if (!GATED.includes(stem)) continue;

  const on = section(lines, 'on');
  if (!on.some((l) => /^  merge_group:/.test(l))) fail(file, 'no merge_group trigger');
  const prStart = on.findIndex((l) => /^  pull_request:/.test(l));
  if (prStart < 0) fail(file, 'no pull_request trigger');
  else {
    for (let i = prStart + 1; i < on.length && !/^  \S/.test(on[i]); i++) {
      if (/^    (paths|paths-ignore|branches-ignore|branches):/.test(on[i])) fail(file, `pull_request has a filter (${on[i].trim()})`);
    }
  }

  const result = all.get('result');
  if (!result) { fail(file, 'no `result` job'); continue; }
  const name = result.find((l) => /^    name:/.test(l)) ?? '';
  if (name.trim() !== `name: 'ci-result: ${stem}'`) fail(file, `result job name is "${name.trim()}", want 'ci-result: ${stem}'`);
  if (!result.some((l) => l.trim() === 'if: always()')) fail(file, 'result job is not `if: always()`');
  const needsLine = result.find((l) => /^    needs:/.test(l)) ?? '';
  const m = /^    needs: \[(.*)\]\s*$/.exec(needsLine);
  if (!m) { fail(file, 'result job needs must be one line: needs: [a, b]'); continue; }
  const needs = new Set(m[1].split(',').map((s) => s.trim()).filter(Boolean));
  const exempt = NOT_GATED[stem] ?? {};
  for (const id of all.keys()) {
    if (id === 'result' || id in exempt) continue;
    if (!needs.has(id)) fail(file, `result job does not need "${id}"`);
  }
  for (const id of needs) if (!all.has(id)) fail(file, `result job needs unknown job "${id}"`);
}

if (errors.length) {
  for (const e of errors) console.error(`ci-result-check: ${e}`);
  process.exit(1);
}
console.log(`ci-result-check: ${GATED.length} workflows, each result job needs all of its jobs`);
