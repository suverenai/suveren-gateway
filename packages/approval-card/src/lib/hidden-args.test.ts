/**
 * Security review 2026-12, 5a: the card hid an argument named `password`, `secret`, `signature`, `apiKey`, … while the
 * gateway still sent its value to the connector, so the person approved a value they could not see. The card now hides
 * only the gateway's own arguments (`ticket_id`, `_source`, `_attachmentsSealed`); every other argument is a row, on
 * the approval rows (argRows, also the phone card) and in the creation view (buildCreationView).
 */
import { describe, it, expect } from 'vitest';
import { argRows, HIDDEN_ARG_KEYS } from './approval-view';
import { buildCreationView } from './preview-render';
import { recordChange } from './record-change';

const FORMERLY_HIDDEN = ['apiKey', 'api_key', 'accessToken', 'access_token', 'password', 'secret', 'signature', '_imagePreview'];
const GATEWAY_OWN = ['ticket_id', '_source', '_attachmentsSealed'];

function args(): Record<string, unknown> {
  const a: Record<string, unknown> = { amount: 10 };
  for (const k of FORMERLY_HIDDEN) a[k] = `value of ${k}`;
  for (const k of GATEWAY_OWN) a[k] = `own ${k}`;
  return a;
}

describe('the card hides only the gateway\'s own arguments', () => {
  it('the hidden set is exactly the gateway\'s own three', () => {
    expect([...HIDDEN_ARG_KEYS].sort()).toEqual([...GATEWAY_OWN].sort());
  });

  it('approval rows show every formerly hidden name with its value, never the gateway\'s own', () => {
    const keys = argRows(args(), undefined, { part: 'all' }).map((r) => r.key);
    for (const k of FORMERLY_HIDDEN) expect(keys).toContain(k);
    for (const k of GATEWAY_OWN) expect(keys).not.toContain(k);
    const secret = argRows(args(), undefined, { part: 'all' }).find((r) => r.key === 'secret');
    expect(secret?.value).toBe('value of secret');
  });

  it('the creation view shows them too', () => {
    const view = buildCreationView(args(), [], undefined);
    const keys = JSON.stringify(view);
    for (const k of FORMERLY_HIDDEN) expect(keys).toContain(`value of ${k}`);
    for (const k of GATEWAY_OWN) expect(keys).not.toContain(`own ${k}`);
  });

  it('the record-change box does not hide an argument starting with "_" (only the gateway\'s own)', () => {
    const change = recordChange({ structured: { name: 'A' } }, { name: 'B', _note: 'shown', _source: { id: 'x' } });
    expect(JSON.stringify(change)).toContain('shown');
    expect(JSON.stringify(change)).not.toContain('_source');
  });
});
