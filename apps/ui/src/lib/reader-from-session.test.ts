import { describe, it, expect } from 'vitest';
import { readerFromSession } from './reader-from-session';

describe('who reads the gateway page', () => {
  it('nobody signed in: not known', () => {
    expect(readerFromSession({ signedIn: false, team: true, role: 'admin', trust: { state: 'verified', self: 'member', adminName: 'Berta' } })).toEqual({ kind: 'unknown' });
  });
  it('alone: personal', () => {
    expect(readerFromSession({ signedIn: true, team: false, trust: null })).toEqual({ kind: 'personal' });
  });
  it('a team, verified by this gateway: the admin themselves, or a member with the name the admin signed', () => {
    expect(readerFromSession({ signedIn: true, team: true, role: 'member', trust: { state: 'verified', self: 'admin' } })).toEqual({ kind: 'admin' });
    expect(readerFromSession({ signedIn: true, team: true, role: 'admin', trust: { state: 'verified', self: 'member', adminName: 'Berta Huber' } })).toEqual({ kind: 'member', adminName: 'Berta Huber' });
    expect(readerFromSession({ signedIn: true, team: true, role: 'admin', trust: { state: 'verified', self: 'member' } })).toEqual({ kind: 'member' });
  });
  it('a team with nothing verified: never a name; the server\'s role only decides whether an ending is added', () => {
    expect(readerFromSession({ signedIn: true, team: true, role: 'member', trust: null })).toEqual({ kind: 'member' });
    expect(readerFromSession({ signedIn: true, team: true, role: 'member', trust: { state: 'warning', adminName: 'Mallory' } })).toEqual({ kind: 'member' });
    expect(readerFromSession({ signedIn: true, team: true, role: 'admin', trust: { state: 'none' } })).toEqual({ kind: 'admin' });
  });
});
