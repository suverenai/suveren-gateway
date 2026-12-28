/**
 * "Ask for changes" on the phone: the note is sealed here and opened by the gateway's own reader (control-plane `decryptProposalContent`),
 * so the two cannot drift. The Authority Server's shape check (`validateNoteEncrypted`: ciphertext and keys of { ct, enc }) is mirrored.
 */
import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '../../../control-plane/src/lib/e2e-crypto';
import { decryptProposalContent } from '../../../control-plane/src/lib/content-crypto';
import { noteNotReadableResult, noteReaders, sealChangeNote } from './change-note';
import { b64uEncode } from '@hap/core/device-keys';
import type { ChainState } from '@hap/core/device-keys';

const chainWith = (devices: Array<{ id: string; kind: 'gateway' | 'approve-app'; pub: Uint8Array; removed?: boolean }>): ChainState => ({
  devices: Object.fromEntries(devices.map((d) => [d.id, { key_id: d.id, kind: d.kind, label: d.id, read_pub: b64uEncode(d.pub), sign_pub: '', removed_seq: d.removed ? 3 : null }])),
  head: { seq: 5, hash: 'h' }, root_did: 'did:key:root',
} as unknown as ChainState);

describe('a change note sealed on the phone', () => {
  it('the gateway opens it with its own key id, and nobody else can', async () => {
    const gw = await generateKeyPair();
    const other = await generateKeyPair();
    const readers = noteReaders(chainWith([
      { id: 'key-gateway-1', kind: 'gateway', pub: gw.publicKey },
      { id: 'key-phone-1', kind: 'approve-app', pub: other.publicKey },
      { id: 'key-gateway-old', kind: 'gateway', pub: other.publicKey, removed: true },
    ]));
    expect(readers.map((r) => r.keyId)).toEqual(['key-gateway-1']); // active gateways only
    const text = 'Use the reply address, not the old one. Keep it short.';
    const sealed = await sealChangeNote(text, readers);
    expect(Object.keys(sealed.keys)).toEqual(['key-gateway-1']);
    expect(sealed.ciphertext).not.toContain('reply');
    // the Authority Server's shape check
    expect(typeof sealed.ciphertext).toBe('string');
    for (const w of Object.values(sealed.keys)) { expect(typeof w.ct).toBe('string'); expect(typeof w.enc).toBe('string'); }
    expect(await decryptProposalContent(sealed, 'user-1', gw.privateKey, 'did:key:root', 'key-gateway-1')).toBe(text);
    await expect(decryptProposalContent(sealed, 'user-1', other.privateKey, 'did:key:root', 'key-gateway-1')).rejects.toThrow();
    await expect(decryptProposalContent(sealed, 'user-1', gw.privateKey, 'did:key:root', 'key-gateway-2')).rejects.toThrow(/No key wrap/);
  });

  it('with no gateway to read it, nothing is sealed', async () => {
    expect(noteReaders(chainWith([{ id: 'p', kind: 'approve-app', pub: new Uint8Array(32) }]))).toEqual([]);
    await expect(sealChangeNote('x', [])).rejects.toThrow('no_note_reader');
  });
});

describe('the line after "Ask for changes" when the AI is somebody else\'s (approved 2026-12-23)', () => {
  it('proposer readable (own AI, same person): nothing added, the old "sent" stamp stands', () => {
    expect(noteNotReadableResult({ createdBy: 'me' }, 'me', undefined)).toBeUndefined();
    expect(noteNotReadableResult({ createdBy: 'me' }, 'me', 'Ben')).toBeUndefined();
  });
  it('proposer is a colleague: the approved line with the name from the signed member list, no pronoun', () => {
    const r = noteNotReadableResult({ createdBy: 'anna' }, 'me', 'Anna Example');
    expect(r).toEqual({ detail: 'Sent back to Anna Example. They cannot read your note yet, so tell them yourself what to change.', noteUnreadable: true });
    expect(r!.detail).not.toMatch(/\b(she|he|her|his|hers)\b/i);
  });
  it('no verified name: the approved line without a name, none is made up', () => {
    expect(noteNotReadableResult({ createdBy: 'anna' }, 'me', undefined)).toEqual({ detail: 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.', noteUnreadable: true });
  });
});
