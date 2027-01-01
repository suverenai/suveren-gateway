/**
 * "suveren.ai" and "support" are the hosted server's words: on a person's own Authority Server they read as its name and
 * "your administrator" (as-host.ts). They only change when the text passes through `hostText` / `liveTexts`. A sentence
 * typed as bare JSX text ("<p>… Tell support.</p>") bypasses that, so no screen may carry one (independent review 2027-01-01).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostText, setAsHost } from './as-host';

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

describe('no host word as bare JSX text', () => {
  it('every line naming suveren.ai or support is a string (passed through hostText/liveTexts) or a comment', () => {
    const bare: string[] = [];
    for (const root of ROOTS) {
      for (const file of tsxFiles(root)) {
        readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (!/\b([Ss]upport|suveren\.ai)\b/.test(line)) return;
          if (/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line)) return;   // a comment
          if (/['"`]/.test(line)) return;                       // inside a string: the string is what is checked elsewhere
          bare.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(bare).toEqual([]);
  });
  it('the content-mismatch sentence reads "your administrator" on an own server', () => {
    const s = 'What the server shows for this request is not what was sealed for you. Nothing can be approved here. Tell support.';
    setAsHost('https://as.example.com');
    try { expect(hostText(s)).toBe('What the server shows for this request is not what was sealed for you. Nothing can be approved here. Contact your administrator.'); }
    finally { setAsHost(undefined); }
  });
});
