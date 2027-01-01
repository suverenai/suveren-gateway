import { describe, it, expect, afterEach } from 'vitest';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { setReader } from '@suveren/approval-card/lib/tell-admin';
import { T, DT, textForCode, EXTRA_CODE_LIST } from './device-texts';
import { PT, pairingErrorText, PAIRING_ERROR_CODES } from './pairing-texts';

/** Every plain sentence of the gateway page's text objects and error codes, read now (with the host now in use). */
function allTexts(): string[] {
  const strings = (o: object) => Object.keys(o).map(k => (o as Record<string, unknown>)[k]).filter((v): v is string => typeof v === 'string');
  return [
    ...strings(T), ...strings(DT), ...strings(PT),
    ...EXTRA_CODE_LIST.map(c => textForCode(c)),
    ...PAIRING_ERROR_CODES.map(c => pairingErrorText(c)),
  ];
}

afterEach(() => { setAsHost(undefined); setReader({ kind: 'unknown' }); });

describe('the server named in the gateway page texts', () => {
  it('names no server until the gateway reports one (there is no default): neutral words (approved)', () => {
    setAsHost(null); // the gateway reported none (/health spUrl: null)
    expect(textForCode('as_unreachable')).toBe('Cannot reach your Authority Server. Check your internet connection and try again.');
    expect(textForCode('recovery_not_done')).toBe('Your Authority Server does not have the new entry yet. Finish in the browser, then try again.');
    expect(T.asWrongServer).toBe('The server that answered is not the Authority Server this gateway was set up with. Nothing was sent. Do not go on, and tell whoever runs your gateway.');
    expect(T.connectHow).toBe('The button opens your Authority Server in your browser. Sign in there with your email, then follow the steps on that page. Then press Connect there and come back to this page.');
  });

  it('is the host of the Authority Server the gateway reports, also after the texts were loaded', () => {
    setAsHost('https://as.example-company.com');
    expect(T.asUnreachable).toBe('Cannot reach as.example-company.com. Check your internet connection and try again.');
    expect(textForCode('as_unreachable')).toContain('as.example-company.com');
    expect(textForCode('recovery_not_done')).not.toContain('suveren.ai');
    expect(pairingErrorText('store_failed')).toContain('as.example-company.com');
    expect(PT.devicesTitle).toBe('Your devices');
  });

  it('a gateway that reports no address (none set, or an older gateway): never suveren.ai', () => {
    setAsHost('https://as.example-company.com');
    setAsHost(undefined);
    expect(T.asUnreachable).toBe('Cannot reach your Authority Server. Check your internet connection and try again.');
    setAsHost(null);
    expect(T.asUnreachable).not.toContain('suveren.ai');
  });

  it('the hosted server is suveren.ai however it is written: nothing is rewritten', () => {
    for (const url of ['https://suveren.ai', 'https://www.suveren.ai', 'https://www.suveren.ai/']) {
      setAsHost(url);
      expect(textForCode('as_unreachable')).toBe('Cannot reach suveren.ai. Check your internet connection and try again.');
      expect(T.asUnreachable).toBe('Cannot reach suveren.ai. Check your internet connection and try again.');
      expect(textForCode('recovery_not_done')).toBe('suveren.ai does not have the new entry yet. Finish in the browser, then try again.');
    }
  });

  it('a host that contains suveren.ai is rewritten once, correctly', () => {
    setAsHost('https://staging.suveren.ai');
    expect(T.asUnreachable).toBe('Cannot reach staging.suveren.ai. Check your internet connection and try again.');
    expect(textForCode('as_unreachable')).toBe('Cannot reach staging.suveren.ai. Check your internet connection and try again.');
    expect(pairingErrorText('store_failed')).toContain('staging.suveren.ai has added');
    expect(pairingErrorText('store_failed')).not.toContain('staging.staging');
    setAsHost('https://as.example-company.com');
    expect(textForCode('as_unreachable')).toBe('Cannot reach as.example-company.com. Check your internet connection and try again.');
  });

  it('an argument passed into a text keeps its own suveren.ai (an email)', () => {
    setAsHost('https://as.example-company.com');
    expect(T.connectedAs('Ann', 'ann@suveren.ai')).toBe('Connected as Ann (ann@suveren.ai). You are signed in.');
  });

  it('on suveren.ai every text stays as written, and ends by who reads', () => {
    setAsHost('https://www.suveren.ai'); // no server set reads neutral words (there is no default); the literals below pin "as written"
    const asWritten = allTexts();
    for (const url of ['https://suveren.ai', 'https://www.suveren.ai']) {
      setAsHost(url);
      expect(allTexts()).toEqual(asWritten);
    }
    expect(T.signinRefused).toBe('suveren.ai did not let this computer in. You can try again. In a company, tell your administrator.');
    expect(T.chainMismatch).toBe('The list of devices for this account does not match what this computer remembers. This computer did not accept the list. The gateway is locked, so your AI cannot act. In a company, tell your administrator.');
    expect(textForCode('device_key_in_chain')).toBe('This computer was part of that account before. Nothing changed. Use another computer.');
    setReader({ kind: 'personal' });
    expect(T.signinRefused).toBe('suveren.ai did not let this computer in. You can try again.');
    setReader({ kind: 'admin' });
    expect(textForCode('device_key_in_chain')).toBe('This computer was part of that account before. Nothing changed. Use another computer.');
    setReader({ kind: 'member' });
    expect(pairingErrorText('as_key_mismatch')).toBe('The phone and this computer do not use the same suveren.ai. Nothing was added. Do not go on. Tell your team admin.');
    setReader({ kind: 'member', adminName: 'Berta Huber' });
    expect(T.connectWrongList).toBe('suveren.ai answered with a list of devices that is not this computer\'s. Nothing was saved. Try again later. Tell Berta Huber, your team admin.'); // a security warning keeps its ending (review 2027-01-01)
  });

  it('on a company\'s own server every ending is "Contact your administrator." whoever reads', () => {
    setAsHost('https://as.example-company.com');
    for (const reader of [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member', adminName: 'Berta Huber' }] as const) {
      setReader(reader);
      expect(allTexts().filter(t => /support|\{\{/i.test(t))).toEqual([]);
      expect(T.signinRefused).toBe('as.example-company.com did not let this computer in. You can try again. Contact your administrator.');
      expect(T.chainMismatch).toBe('The list of devices for this account does not match what this computer remembers. This computer did not accept the list. The gateway is locked, so your AI cannot act. Contact your administrator.');
      expect(textForCode('device_key_in_chain')).toBe('This computer was part of that account before. Nothing changed. Use another computer.');
      expect(pairingErrorText('passkey_required')).toBe('as.example-company.com did not accept the passkey of the phone. Nothing changed. Try again later.');
    }
  });

  it('an argument passed into a text is never read as an ending', () => {
    setAsHost('https://as.example-company.com');
    expect(T.connectedAs('Ann', 'a {{tell-admin}} b')).toBe('Connected as Ann (a {{tell-admin}} b). You are signed in.');
  });
});
