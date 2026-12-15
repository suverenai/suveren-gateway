import { describe, it, expect } from 'vitest';
import { trackFocus } from './useFormInProgress';

function setup() {
  const handlers = new Map<string, () => void>();
  const target = {
    addEventListener: (t: string, h: () => void) => { handlers.set(t, h); },
    removeEventListener: (t: string) => { handlers.delete(t); },
  } as unknown as Pick<Document, 'addEventListener' | 'removeEventListener'>;
  let updates = 0;
  const deferred: Array<() => void> = [];
  const stop = trackFocus(target, () => { updates++; }, (fn) => deferred.push(fn));
  const fire = (t: string) => handlers.get(t)!();
  const flush = () => deferred.splice(0).forEach((f) => f());
  return { fire, flush, stop, handlers, count: () => updates };
}

describe('trackFocus: the bar must not move between mousedown and mouseup', () => {
  it('focusin without a pressed pointer updates at once', () => {
    const s = setup();
    s.fire('focusin');
    expect(s.count()).toBe(1);
  });
  it('focusin while pressed waits for the release (button pressed while a field has focus)', () => {
    const s = setup();
    s.fire('pointerdown');
    s.fire('focusout');
    s.fire('focusin');
    expect(s.count()).toBe(0);
    s.fire('pointerup');
    expect(s.count()).toBe(0);
    s.flush();
    expect(s.count()).toBe(1);
  });
  it('focusout while pressed waits too; without a press it updates after the browser moved focus', () => {
    const s = setup();
    s.fire('focusout');
    expect(s.count()).toBe(0);
    s.flush();
    expect(s.count()).toBe(1);
    s.fire('pointerdown');
    s.fire('focusout');
    s.flush();
    expect(s.count()).toBe(1);
    s.fire('pointercancel');
    s.flush();
    expect(s.count()).toBe(2);
  });
  it('a press with no focus change causes no update; cleanup removes the listeners', () => {
    const s = setup();
    s.fire('pointerdown');
    s.fire('pointerup');
    s.flush();
    expect(s.count()).toBe(0);
    s.stop();
    expect(s.handlers.size).toBe(0);
  });
});
