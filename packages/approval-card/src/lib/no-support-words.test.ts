/**
 * Suveren gives no support and shows no Suveren contact (owner decision 2027-01-01): no sentence of the shared texts, read for any
 * reader and on either kind of server, promises support, names a contact address, or still holds the ending's marker.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as pairingTexts from './pairing-texts';
import * as approveGate from './approve-gate';
import * as mandateTexts from '../mandate-screens/texts';
import { collectTexts } from './collect-texts';
import { setAsHost } from './as-host';
import { setReader, type Reader } from './tell-admin';

const READERS: Reader[] = [{ kind: 'unknown' }, { kind: 'personal' }, { kind: 'admin' }, { kind: 'member' }, { kind: 'member', adminName: 'Berta Huber' }];
const SERVERS = ['https://www.suveren.ai', 'https://as.example-company.com', null];

afterEach(() => { setAsHost('https://www.suveren.ai'); setReader({ kind: 'unknown' }); });

describe('no shared text promises support or names a Suveren contact', () => {
  it('reads clean for every reader and server', () => {
    let count = 0;
    for (const server of SERVERS) for (const reader of READERS) {
      setAsHost(server); setReader(reader);
      for (const mod of [pairingTexts, approveGate, mandateTexts]) {
        for (const t of collectTexts(mod)) {
          count++;
          expect(t, t).not.toMatch(/\bsupport\b|[\w.-]+@suveren\.ai|mailto:|\{\{|tell-admin/i);
        }
      }
    }
    expect(count).toBeGreaterThan(500);
  });
});
