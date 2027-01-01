/**
 * "suveren.ai" and "support" are the hosted server's words: on a person's own Authority Server they read as its name and
 * "your administrator" (as-host.ts). They only change when the text passes through `hostText` / `liveTexts`. A sentence
 * typed as bare JSX text ("<p>… Tell support.</p>") bypasses that, so no screen may carry one (independent review 2027-01-01).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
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

const HOST_WORD = /\b(support|suveren\.ai)\b/i;

/**
 * Every place a host word reaches the screen WITHOUT hostText: JSX text, a string or template written straight into JSX
 * (`{'… support'}`, `title="… support"`), parsed with the TypeScript compiler (no line heuristics: a quote on the same line
 * does not hide anything). A string inside a call (`hostText('…')`, a texts object, a function) is not JSX and is checked by
 * the texts tests.
 */
export function bareHostWords(source: string, file = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const at = (n: ts.Node) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.getText().trim().slice(0, 120)}`;
  const literal = (e: ts.Node | undefined): e is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression =>
    !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e));
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n) && HOST_WORD.test(n.getText())) out.push(at(n));
    if (ts.isJsxExpression(n) && literal(n.expression) && HOST_WORD.test(n.expression.getText())) out.push(at(n));
    if (ts.isJsxAttribute(n) && n.initializer && (ts.isStringLiteral(n.initializer) || (ts.isJsxExpression(n.initializer) && literal(n.initializer.expression))) && HOST_WORD.test(n.initializer.getText())) out.push(at(n));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('no host word as bare JSX text', () => {
  it('no screen puts suveren.ai or support on the page without hostText/liveTexts', () => {
    const bare: string[] = [];
    for (const root of ROOTS) for (const file of tsxFiles(root)) bare.push(...bareHostWords(readFileSync(file, 'utf8'), file));
    expect(bare).toEqual([]);
  });
  it('the scan catches every form, also with a quote on the same line', () => {
    expect(bareHostWords(`const a = <p>It's broken. Tell support.</p>;`)).toHaveLength(1);
    expect(bareHostWords(`const a = <p>{'Tell support.'}</p>;`)).toHaveLength(1);
    expect(bareHostWords('const a = <p>{`Open suveren.ai`}</p>;')).toHaveLength(1);
    expect(bareHostWords(`const a = <a title="Ask support">x</a>;`)).toHaveLength(1);
    expect(bareHostWords(`const a = <p>{hostText('Tell support.')}</p>;`)).toHaveLength(0);
    expect(bareHostWords(`// Tell support\nconst a = <p>{T.x}</p>;`)).toHaveLength(0);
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
