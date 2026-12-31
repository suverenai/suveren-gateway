/** Generic starter text for the Intent step, shown as a placeholder when the integration has no starter text of its own. */
export const INTENT_TEMPLATE = `Why — What's the situation? Why does this need to happen?

Goal — What should the agent try to achieve?

Watch out — What should the agent avoid or be careful about?`;

/** The integration's own starter text when it has one (put into the field as editable text), else the generic template. */
export function intentPlaceholder(hint: string | undefined | null): string {
  return hint && hint.trim() ? hint : INTENT_TEMPLATE;
}

/** Under Continue while the field still holds the starter text unchanged. Approved 2026-12-29 (text round item 14). */
export const STARTER_UNCHANGED_HINT = 'Change the text so it says what you want. It is signed as your words.';

/**
 * May the person continue with this intent? The starter text (in the field from the start, or the placeholder) never counts
 * as the intent on its own: it is the person's words that are signed (67f22180). So Continue needs text that is not
 * empty and not the starter text unchanged. Since 2026-12-30 the integration's starter text is in the field from the start.
 */
export function intentReady(intent: string, starter: string): boolean {
  const t = squash(intent);
  return t !== '' && t !== squash(starter);
}

/** Whitespace-insensitive form: line endings, blank lines and double spaces are not a change of words. */
function squash(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
