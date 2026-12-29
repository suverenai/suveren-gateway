/** Starter text for the Intent step. It is shown as a placeholder only; it is never the intent. */
export const INTENT_TEMPLATE = `Why — What's the situation? Why does this need to happen?

Goal — What should the agent try to achieve?

Watch out — What should the agent avoid or be careful about?`;

/** The integration's own hint when it has one, else the generic template. */
export function intentPlaceholder(hint: string | undefined | null): string {
  return hint && hint.trim() ? hint : INTENT_TEMPLATE;
}

/** Button beside the empty intent field: copies the starter text into the field so the person can edit it.
 *  A placeholder cannot be edited (the first key clears it), so without this the starter text can only be retyped.
 *  Approved 2026-12-29 (text round item 14). */
export const START_FROM_STARTER_LABEL = 'Start from this text';

/** Under Continue while the field still holds the starter text unchanged. Approved 2026-12-29 (text round item 14). */
export const STARTER_UNCHANGED_HINT = 'Change the text so it says what you want. It is signed as your words.';

/**
 * May the person continue with this intent? The starter text (placeholder, or copied in by the button) never counts
 * as the intent on its own: it is the person's words that are signed (67f22180). So Continue needs text that is not
 * empty and not the starter text unchanged.
 */
export function intentReady(intent: string, starter: string): boolean {
  const t = squash(intent);
  return t !== '' && t !== squash(starter);
}

/** Whitespace-insensitive form: line endings, blank lines and double spaces are not a change of words. */
function squash(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
