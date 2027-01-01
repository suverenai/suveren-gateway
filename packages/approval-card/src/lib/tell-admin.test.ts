import { describe, it, expect, afterEach } from 'vitest';
import { setAsHost, hostText, liveTexts } from './as-host';
import { TELL_ADMIN, setReader, sanitizeAdminName, tellAdminSentence, ADMIN_NAME_MAX } from './tell-admin';

const BASE = 'Nothing was decided.';
const T = BASE + TELL_ADMIN;

afterEach(() => { setAsHost('https://www.suveren.ai'); setReader({ kind: 'unknown' }); });

describe('the ending of a message, by who reads', () => {
  it('not known yet (sign-in failed, nothing held): "In a company, tell your administrator."', () => {
    setReader({ kind: 'unknown' });
    expect(hostText(T)).toBe('Nothing was decided. In a company, tell your administrator.');
  });
  it('alone or the team\'s admin: no ending, and no stray space', () => {
    setReader({ kind: 'personal' });
    expect(hostText(T)).toBe(BASE);
    setReader({ kind: 'admin' });
    expect(hostText(T)).toBe(BASE);
  });
  it('a team member: with the verified name, else "your team admin"', () => {
    setReader({ kind: 'member', adminName: 'Berta Huber' });
    expect(hostText(T)).toBe('Nothing was decided. Tell Berta Huber, your team admin.');
    setReader({ kind: 'member' });
    expect(hostText(T)).toBe('Nothing was decided. Tell your team admin.');
    setReader({ kind: 'member', adminName: '\u0000\u202E' });
    expect(hostText(T)).toBe('Nothing was decided. Tell your team admin.');
  });
  it('a company\'s own server: "Contact your administrator." whoever reads', () => {
    setAsHost('https://as.example.com');
    for (const r of [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member', adminName: 'Berta' }] as const) {
      setReader(r);
      expect(hostText(T)).toBe('Nothing was decided. Contact your administrator.');
      expect(tellAdminSentence(true)).toBe('Contact your administrator.');
    }
  });
  it('is resolved whether or not a server is known, and the marker never reaches the output', () => {
    for (const host of [undefined, null, 'https://www.suveren.ai', 'https://as.example.com']) {
      setAsHost(host);
      expect(hostText(T)).not.toMatch(/\{\{|tell-admin/);
    }
    setAsHost(null);
    setReader({ kind: 'member', adminName: 'Berta' });
    expect(hostText('suveren.ai said no.' + TELL_ADMIN)).toBe('Your Authority Server said no. Tell Berta, your team admin.');
  });
  it('a liveTexts function: the ending is added once, and an argument that looks like the marker is left alone', () => {
    const L = liveTexts({ f: (x: string) => `Could not do ${x}.` + TELL_ADMIN });
    setReader({ kind: 'member', adminName: 'Berta' });
    expect(L.f('it')).toBe('Could not do it. Tell Berta, your team admin.');
    expect(L.f('{{tell-admin}}')).toBe('Could not do {{tell-admin}}. Tell Berta, your team admin.');
  });
  it('a name cannot break the sentence: control, bidi and markup characters go, the length is capped', () => {
    expect(sanitizeAdminName('Berta\u0000 Hu\u202Ebe\nr')).toBe('Berta Hube r'); // a line break is a space, never a new line
    expect(sanitizeAdminName('  Anne-Marie  O\'Neil ')).toBe('Anne-Marie O\'Neil');
    expect(sanitizeAdminName('<b>x</b>{{tell-admin}}')).toBe('bxbtell-admin');
    expect(sanitizeAdminName('a'.repeat(200))).toHaveLength(ADMIN_NAME_MAX);
    expect(sanitizeAdminName('\u0001\u0002')).toBeUndefined();
    expect(sanitizeAdminName(42)).toBeUndefined();
    expect(sanitizeAdminName('Ünal Çelik')).toBe('Ünal Çelik');
  });
  it('OWN_SERVER_ADMIN: "Contact your administrator." only on an own server, nothing on suveren.ai whoever reads', async () => {
    const { OWN_SERVER_ADMIN } = await import('./tell-admin');
    const t = 'This account is suspended. Nothing was changed.' + OWN_SERVER_ADMIN;
    setReader({ kind: 'member', adminName: 'Berta' });
    setAsHost('https://www.suveren.ai');
    try { expect(hostText(t)).toBe('This account is suspended. Nothing was changed.'); } finally { setAsHost(undefined); }
    setAsHost('https://as.example.com');
    try { expect(hostText(t)).toBe('This account is suspended. Nothing was changed. Contact your administrator.'); } finally { setAsHost(undefined); setReader({ kind: 'unknown' }); }
  });
  it('signed in, no team checked (the phone): "If you are in a team, tell your team admin."; an own server still names the administrator', () => {
    setReader({ kind: 'no-team-checked' });
    try {
      setAsHost('https://www.suveren.ai');
      expect(hostText('Do not approve it.' + TELL_ADMIN)).toBe('Do not approve it. If you are in a team, tell your team admin.');
      setAsHost('https://as.example.com');
      expect(hostText('Do not approve it.' + TELL_ADMIN)).toBe('Do not approve it. Contact your administrator.');
    } finally { setAsHost(undefined); setReader({ kind: 'unknown' }); }
  });
});
