/**
 * "suveren.ai" is the hosted server's word: on a person's own Authority Server it reads as its name (as-host.ts). It only
 * changes when the text passes through `hostText` / `liveTexts`. A sentence typed as bare JSX text ("<p>… suveren.ai …</p>")
 * bypasses that, so no screen may carry one (independent review 2027-01-01). "support" may not appear at all: Suveren gives no
 * support (owner decision 2027-01-01), so no screen promises it, as a string or as bare JSX text.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostText, setAsHost } from './as-host';
import { TELL_ADMIN, setReader } from './tell-admin';

const ROOTS = ['../../src', '../../../../apps/approve/src', '../../../../apps/ui/src'].map((r) => join(__dirname, r));

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'fixture') out.push(...tsxFiles(p)); }
    else if (p.endsWith('.tsx') && !/\.test\.tsx$/.test(p)) out.push(p);
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (!['node_modules', 'fixture', '__tests__', 'test', 'dist'].includes(name)) out.push(...sourceFiles(p)); }
    else if (/\.(tsx?|mjs|js)$/.test(p) && !/\.(test|spec)\.[tj]sx?$/.test(p) && !p.endsWith('.d.mts')) out.push(p);
  }
  return out;
}

describe('no host word as bare JSX text', () => {
  it('every line naming suveren.ai or support is a string (passed through hostText/liveTexts) or a comment', () => {
    const bare: string[] = [];
    for (const root of ROOTS) {
      for (const file of tsxFiles(root)) {
        readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (!/\b(support|suveren\.ai)\b/i.test(line)) return;
          if (/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line)) return;   // a comment
          if (/['"`]/.test(line)) return;                       // inside a string: the string is what is checked elsewhere
          bare.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(bare).toEqual([]);
  });
  it('no source line of the product promises "support" or names a Suveren contact address (owner decision 2027-01-01)', () => {
    const roots = [...ROOTS, ...['../../../../apps/mcp-server/src', '../../../../apps/control-plane/src', '../../../../bundle/bin', '../../../../bundle/lib'].map((r) => join(__dirname, r))];
    const found: string[] = [];
    for (const root of roots) {
      for (const file of sourceFiles(root)) {
        readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line)) return;   // a comment
          const code = line.replace(/Application Support/g, '');
          if (/\bsupport\b/i.test(code) || /[\w.-]+@suveren\.ai|mailto:|suveren\.ai\/(support|contact|help)/i.test(code)) found.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(found).toEqual([]);
  });
  it('the content-mismatch sentence ends with "Contact your administrator." on an own server, by who reads elsewhere', () => {
    const s = 'What the server shows for this request is not what was sealed for you. Nothing can be approved here.' + TELL_ADMIN;
    setAsHost('https://as.example.com');
    try { expect(hostText(s)).toBe('What the server shows for this request is not what was sealed for you. Nothing can be approved here. Contact your administrator.'); }
    finally { setAsHost(undefined); }
    setAsHost('https://www.suveren.ai');
    setReader({ kind: 'member', adminName: 'Berta Huber' });
    try { expect(hostText(s)).toBe('What the server shows for this request is not what was sealed for you. Nothing can be approved here. Tell Berta Huber, your team admin.'); }
    finally { setAsHost(undefined); setReader({ kind: 'unknown' }); }
  });
});
