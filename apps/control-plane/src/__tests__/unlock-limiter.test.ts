import { describe, it, expect } from 'vitest';
import { UnlockLimiter, FREE_ATTEMPTS, BASE_LOCKOUT_MS, DECAY_MS } from '../lib/unlock-limiter';

describe('UnlockLimiter', () => {
  it('blocks after the free attempts, and the wait grows', () => {
    let t = 0;
    const l = new UnlockLimiter({ now: () => t });
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(l.begin().allowed).toBe(true);
    expect(l.begin()).toMatchObject({ allowed: false });
    t += BASE_LOCKOUT_MS + 1;
    expect(l.begin().allowed).toBe(true);
    t += BASE_LOCKOUT_MS + 1;
    expect(l.begin().allowed).toBe(false);
  });

  it('failures decay: after a quiet period the counter starts again', () => {
    let t = 0;
    const l = new UnlockLimiter({ now: () => t });
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) l.begin();   // four failures, none ever succeeded
    t += DECAY_MS + 1;
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) expect(l.begin().allowed).toBe(true);
    expect(l.begin().allowed).toBe(true);                     // would be the 8th failure without decay
  });

  /** begin() that must be allowed; returns its forgive. */
  const go = (l: UnlockLimiter): (() => void) => {
    const a = l.begin();
    if (!a.allowed) throw new Error('refused');
    return a.forgive;
  };

  it('a forgiven attempt leaves earlier wrong guesses standing', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) l.begin();   // four wrong guesses stand
    for (let i = 0; i < 20; i++) go(l)();
    expect(l.begin().allowed).toBe(true);                     // the 5th guess is still allowed...
    expect(l.begin().allowed).toBe(false);                    // ...and the 6th is refused: forgiving reset nothing
  });

  it('forgiving the attempt that started a lockout lifts it', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) l.begin();
    go(l)();                                                  // the 5th: it sets the wait for the next one
    expect(l.begin().allowed).toBe(true);
  });

  it('a forgiven attempt after a served wait does not lock again (restores the state from before it)', () => {
    let t = 0;
    const l = new UnlockLimiter({ now: () => t });
    for (let i = 0; i < FREE_ATTEMPTS; i++) l.begin();        // five wrong guesses: 30 s
    expect(l.begin().allowed).toBe(false);
    t += BASE_LOCKOUT_MS + 1000;                              // the wait is served
    go(l)();                                                  // refused early (busy, already on): forgiven
    t += 1000;
    expect(l.begin().allowed, 'the person unlocking one second later').toBe(true);
  });

  it('a forgiven attempt does not refresh the clock that makes old failures fade', () => {
    let t = 0;
    const l = new UnlockLimiter({ now: () => t });
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) l.begin();    // four failures at t = 0
    t = DECAY_MS - 1000;
    go(l)();
    t = DECAY_MS + 1;                                         // a forgiven attempt must not have moved the clock
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(l.begin().allowed, String(i)).toBe(true);
  });

  it('with other attempts since, only this one is taken back (and the wait follows the count that stands)', () => {
    let t = 0;
    const l = new UnlockLimiter({ now: () => t });
    for (let i = 0; i < FREE_ATTEMPTS; i++) l.begin();        // five wrong guesses at t = 0
    t = 31_000;
    const mine = go(l);                                       // 6th: waits 60 s
    t = 92_000;
    expect(l.begin().allowed).toBe(true);                     // 7th (someone else's guess): waits 120 s from 92 s
    mine();                                                   // failures 6 stand: the wait is 60 s from the last failure (92 s)
    t = 151_000;
    expect(l.begin().allowed, 'still inside the wait of count 6').toBe(false);
    t = 153_000;
    expect(l.begin().allowed).toBe(true);
  });

  it('with other attempts since below the limit, one forgive lowers the count by one only; twice does nothing more', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    l.begin(); l.begin();                                     // two guesses
    const a = go(l);                                          // third
    go(l);                                                    // fourth (someone else's)
    a(); a();                                                 // forgiving twice counts once
    expect(l.begin().allowed).toBe(true);                     // count 4
    expect(l.begin().allowed).toBe(true);                     // count 5 (still allowed)
    expect(l.begin().allowed).toBe(false);                    // 3 standing + these two = the limit: forgiving twice took back one only
  });

  it('a success since makes a forgive a no-op even when failures were counted after it', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    const a = go(l);                                          // A begins
    go(l);                                                    // B begins ...
    l.succeed();                                              // ... and B's password was right: everything so far is forgotten
    for (let i = 0; i < FREE_ATTEMPTS; i++) l.begin();        // five wrong guesses after it: locked
    a();                                                      // A is forgiven late: it must not lift that lock
    expect(l.begin().allowed).toBe(false);
  });

  it('after a success since, a forgive changes nothing', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    const a = go(l);
    l.succeed();
    a();
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(l.begin().allowed).toBe(true);
  });

  it('a success forgets the failures', () => {
    const l = new UnlockLimiter({ now: () => 0 });
    for (let i = 0; i < FREE_ATTEMPTS - 1; i++) l.begin();
    l.succeed();
    for (let i = 0; i < FREE_ATTEMPTS; i++) expect(l.begin().allowed).toBe(true);
  });
});
