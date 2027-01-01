/**
 * The Windows login task is per person (Suveren-<SID>), and the installer must neither hide a failed
 * setup nor install as System. The task itself is exercised for real by the Windows jobs
 * (autostart.yml, publish-windows.yml); these pin the pure parts and the installer's wiring text.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseWhoamiSid, windowsTaskName, WINDOWS_LEGACY_TASK_NAME } from '../../../../bundle/lib/autostart-templates.mjs';

const wxs = readFileSync(join(__dirname, '../../../../bundle/windows/wix/Product.wxs'), 'utf8');

describe('parseWhoamiSid', () => {
  it('reads the SID from whoami CSV output on any locale', () => {
    expect(parseWhoamiSid('"DESKTOP-1\\anna","S-1-5-21-111-222-333-1001"\r\n')).toBe('S-1-5-21-111-222-333-1001');
    expect(parseWhoamiSid('"NT AUTHORITY\\SYSTEM","S-1-5-18"')).toBe('S-1-5-18');
  });
  it('is null for anything else', () => {
    expect(parseWhoamiSid('')).toBeNull();
    expect(parseWhoamiSid('ERROR: Access is denied.')).toBeNull();
    expect(parseWhoamiSid(undefined as unknown as string)).toBeNull();
  });
});

describe('windowsTaskName', () => {
  it('is Suveren-<SID>, stable and different per person', () => {
    const a = windowsTaskName('S-1-5-21-1-2-3-1001');
    expect(a).toBe('Suveren-S-1-5-21-1-2-3-1001');
    expect(windowsTaskName('S-1-5-21-1-2-3-1001')).toBe(a);
    expect(windowsTaskName('S-1-5-21-1-2-3-1002')).not.toBe(a);
    expect(a).not.toBe(WINDOWS_LEGACY_TASK_NAME);
  });
  it('never falls back to the shared name', () => {
    for (const bad of ['', 'anna', 'S-1-5', "S-1-5-21-1'; calc", null, undefined]) {
      expect(() => windowsTaskName(bad as unknown as string)).toThrow();
    }
  });
});

describe('installer wiring (Product.wxs)', () => {
  it('registers and starts the task with a return value that is checked, never ignored', () => {
    for (const id of ['RegisterGatewayTask', 'StartGatewayAfterInstall']) {
      const m = new RegExp(`<CustomAction[^>]*Id="${id}"[^>]*/>`, 's').exec(wxs);
      expect(m, id).not.toBeNull();
      expect(m![0]).toContain('Return="check"');
    }
  });
  it('no custom action uses the fixed machine-wide task name for the user own task', () => {
    expect(wxs).not.toMatch(/\/Run \/TN Suveren\b/);
    expect(wxs).not.toMatch(/\/Create \/TN Suveren\b/);
  });
  it('refuses LocalSystem with the approved text, and only that account', () => {
    expect(wxs).toContain('Install Suveren as the person who uses this computer, not as System. In Intune, set the install behaviour to User.');
    expect(wxs).toContain('Installed OR UserSID &lt;&gt; &quot;S-1-5-18&quot;');
  });
});
