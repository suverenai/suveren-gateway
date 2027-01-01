/**
 * Suveren gives no support and shows no Suveren contact (owner decision 2027-01-01): no sentence of the gateway page's device and pairing texts, read for any reader
 * and on either kind of server, promises support, names a contact address, or still holds the ending's marker.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as device from './device-texts';
import * as pairing from './pairing-texts';
import { collectTexts } from '@suveren/approval-card/lib/collect-texts';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { setReader, type Reader } from '@suveren/approval-card/lib/tell-admin';

const READERS: Reader[] = [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member' }, { kind: 'member', adminName: 'Berta Huber' }];
afterEach(() => { setAsHost('https://www.suveren.ai'); setReader({ kind: 'unknown' }); });

describe('no gateway page text promises support or names a Suveren contact', () => {
  it('reads clean for every reader and server', () => {
    let count = 0;
    for (const server of ['https://www.suveren.ai', 'https://as.example-company.com', null]) for (const reader of READERS) {
      setAsHost(server); setReader(reader);
      const all = [
        ...collectTexts(device), ...collectTexts(pairing),
        ...device.EXTRA_CODE_LIST.map((c) => device.textForCode(c)),
        ...pairing.PAIRING_ERROR_CODES.map((c) => pairing.pairingErrorText(c)),
        device.textForCode('no_such_code'), pairing.pairingErrorText('no_such_code'),
      ];
      for (const t of all) {
        count++;
        expect(t, t).not.toMatch(/\bsupport\b|[\w.-]+@suveren\.ai|mailto:|\{\{|tell-admin/i);
      }
    }
    expect(count).toBeGreaterThan(1000);
  });
});
