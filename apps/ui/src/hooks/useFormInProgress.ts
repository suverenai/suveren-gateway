import { useEffect, useState } from 'react';
import { isFormInProgress, isTypingTarget, isWizardRoute } from '../lib/approval-panel';

/** Elements that belong to the approval panel itself — typing there is not "a form in progress". */
const OWN_UI = '[data-apr-ui]';
const DIALOGS = '.modal-backdrop, [role="dialog"][aria-modal="true"]';

function read(pathname: string): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  const fieldFocused = isTypingTarget(el) && !el?.closest(OWN_UI);
  // A dialog counts unless it is one of ours.
  const modalOpen = Array.from(document.querySelectorAll(DIALOGS)).some((d) => !d.closest(OWN_UI));
  return isFormInProgress({ modalOpen, fieldFocused, wizardRoute: isWizardRoute(pathname) });
}

type Target = Pick<Document, 'addEventListener' | 'removeEventListener'>;

/**
 * Runs `update` when focus moves, but never between a pointer press and its release:
 * hiding the bar in between shifted the page and the click landed on the element below
 * (focusout 2026-11-06, e2e core-objects E; focusin 2026-12-15: pressing a button moves
 * focus from the field on mousedown). Returns the cleanup.
 */
export function trackFocus(target: Target, update: () => void, defer: (fn: () => void) => void = (fn) => { window.setTimeout(fn, 0); }): () => void {
  let pressed = false;
  let pending = false;
  const onDown = () => { pressed = true; };
  const onUp = () => {
    pressed = false;
    if (pending) { pending = false; defer(update); }
  };
  const onIn = () => {
    if (pressed) { pending = true; return; }
    update();
  };
  // focusout fires before the next element has focus: look again after the browser has moved it.
  const afterOut = () => {
    if (pressed) { pending = true; return; }
    defer(update);
  };
  target.addEventListener('pointerdown', onDown, true);
  target.addEventListener('pointerup', onUp, true);
  target.addEventListener('pointercancel', onUp, true);
  target.addEventListener('focusin', onIn);
  target.addEventListener('focusout', afterOut);
  return () => {
    target.removeEventListener('focusin', onIn);
    target.removeEventListener('focusout', afterOut);
    target.removeEventListener('pointerdown', onDown, true);
    target.removeEventListener('pointerup', onUp, true);
    target.removeEventListener('pointercancel', onUp, true);
  };
}

/**
 * True while the person is typing in a form or dialog: focus in a text field,
 * a dialog open, or the new-mandate wizard. The approval panel never slides
 * over this; it waits (and shows a bar instead).
 */
export function useFormInProgress(pathname: string): boolean {
  const [typing, setTyping] = useState(() => read(pathname));
  useEffect(() => {
    const update = () => setTyping(read(pathname));
    update();
    const stop = trackFocus(document, update);
    // Dialogs appear and go without focus events of their own.
    const mo = new MutationObserver(update);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => {
      stop();
      mo.disconnect();
    };
  }, [pathname]);
  return typing;
}
