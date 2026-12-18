/** Starter text for the Intent step. It is shown as a placeholder only; it is never the intent. */
export const INTENT_TEMPLATE = `Why — What's the situation? Why does this need to happen?

Goal — What should the agent try to achieve?

Watch out — What should the agent avoid or be careful about?`;

/** The integration's own hint when it has one, else the generic template. */
export function intentPlaceholder(hint: string | undefined | null): string {
  return hint && hint.trim() ? hint : INTENT_TEMPLATE;
}
