/** Page texts approved word for word on 2026-11-30 (temp/copy-final-2026-11-30.md, section B): pinned so a later edit is deliberate. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { T } from './device-texts';
import { PT } from './pairing-texts';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { PASSKEY_TEXT } from '@suveren/approval-card/components/DashboardPasskeyCard';

const components = join(__dirname, '..', 'components');

describe('approved page texts (B)', () => {
  it('B1 add a phone: the phone decides too', () => {
    expect(PT.addPhoneIntro).toBe('The Suveren app on your phone becomes one of your devices. You can read requests there and approve or reject them.');
  });
  it('B5 Connect: press Connect on suveren.ai, then come back', () => {
    setAsHost('https://www.suveren.ai'); // approved for the hosted server, the one it names
    expect(T.connectHow).toBe('The button opens suveren.ai in your browser. Sign in there with your email, then follow the steps on that page. Then press Connect there and come back to this page.');
  });
  it('B9 the dashboard passkey: no API key, no password typed', () => {
    setAsHost('https://www.suveren.ai'); // approved for the hosted server, the one it names
    expect(PASSKEY_TEXT.what).toBe('With this passkey you sign in to your suveren.ai dashboard without typing a password. It works as long as the device that approved it stays one of your devices.');
  });
  it('B10 the menu is called Connectors', () => {
    expect(readFileSync(join(components, 'BoundsEditor.tsx'), 'utf8')).toContain('<Link to="/integrations">Connectors</Link>.');
    const picker = readFileSync(join(components, 'AuthorizePicker.tsx'), 'utf8');
    expect(picker).toContain('Go to Connectors');
    expect(picker).not.toContain('Go to Integrations');
  });
  it('B2 Settings: the unlock password with device keys, the API key text kept for the others', () => {
    const src = readFileSync(join(components, 'AutostartToggle.tsx'), 'utf8');
    expect(src).toMatch(/deviceKeysSwitch && passwordSet \?/);
    expect(src.replace(/\s+/g, ' ')).toContain('After any restart the Suveren Gateway comes back <strong>locked</strong>: you unlock it with {unlockWith(state.platform)}, because nothing stored on this computer can unlock it for you.');
    expect(src.replace(/\s+/g, ' ')).toContain('you enter your API key once to unlock it, because nothing stored on this machine can unlock it for you.');
  });
});
