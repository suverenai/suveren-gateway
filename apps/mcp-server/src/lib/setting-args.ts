/**
 * Setting arguments — a write argument whose value the PERSON sets once in the
 * connector's settings, never the AI.
 *
 * A manifest declares, per write tool, `settingArgs: { "<connector argument>":
 * "<credential field key>" }` (tool-gating-types.ts). On every call of that
 * tool the gateway puts the setting's CURRENT value into the argument, before
 * anything else looks at the call: the card, the content hash, the proposal,
 * the ticket and the downstream call all carry the value from the setting.
 *
 *   - The AI leaves it out (it is removed from the schema the AI sees): the
 *     gateway fills it in.
 *   - The AI sends the same value: accepted (it changes nothing).
 *   - The AI sends a different value: refused. Silently replacing it would let
 *     the AI believe it chose where the call goes; a refusal says plainly that
 *     it cannot.
 *   - The setting is empty, or does not match its field's declared `format`:
 *     refused, fail closed, before any mandate, proposal or ticket.
 *
 * Generic: no connector, tool or field name appears here. Every name in a
 * refusal comes from the manifest (the argument name, the field's label).
 */

/** Value formats a non-secret setting field may declare (`format` on a credential field). */
export const SETTING_FORMATS = ['https-url'] as const;
export type SettingFormat = typeof SETTING_FORMATS[number];

/**
 * Why `value` is not a valid `format` value, or null when it is. `https-url`:
 * an absolute https address with a host and no user name or password in it.
 */
export function settingFormatProblem(format: string | undefined, value: string): string | null {
  if (format === undefined) return null;
  if (format === 'https-url') {
    let u: URL;
    try { u = new URL(value); } catch { return 'is not a web address'; }
    if (u.protocol !== 'https:') return 'is not an https:// address';
    if (!u.hostname) return 'has no host';
    if (u.username || u.password) return 'contains a user name or password';
    return null;
  }
  return `has an unknown format "${format}"`;
}

/** The slice of a manifest credential field this rule reads. */
export interface SettingFieldInfo {
  label: string;
  format?: string;
}

export type SettingArgsOutcome =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; reason: 'unset' | 'invalid' | 'differs'; arg: string; label: string; problem?: string };

/**
 * Put each declared setting's current value into its argument. `settings` is
 * the connector's stored settings (undefined while none are known: every
 * declared setting then reads as empty, and the call is refused). `fields`
 * gives each setting key's label and format, from the manifest.
 */
export function applySettingArgs(
  settingArgs: Record<string, string> | undefined,
  settings: Record<string, string> | undefined,
  fields: Record<string, SettingFieldInfo | undefined>,
  args: Record<string, unknown>,
): SettingArgsOutcome {
  if (!settingArgs) return { ok: true, args };
  let out = args;
  for (const [arg, key] of Object.entries(settingArgs)) {
    const label = fields[key]?.label ?? key;
    const value = settings?.[key]?.trim() ?? '';
    if (value === '') return { ok: false, reason: 'unset', arg, label };
    const problem = settingFormatProblem(fields[key]?.format, value);
    if (problem) return { ok: false, reason: 'invalid', arg, label, problem };
    const given = args[arg];
    const omitted = given === undefined || given === null || (typeof given === 'string' && given.trim() === '');
    if (!omitted && !(typeof given === 'string' && given.trim() === value)) {
      return { ok: false, reason: 'differs', arg, label };
    }
    if (out === args) out = { ...args };
    out[arg] = value;
  }
  return { ok: true, args: out };
}

/** The AI-facing refusal for a failed {@link applySettingArgs}. Names the argument and the setting, never its value. */
export function settingArgsRefusalText(
  toolName: string,
  outcome: Extract<SettingArgsOutcome, { ok: false }>,
): string {
  const tail = 'Nothing ran and no ticket was requested.';
  if (outcome.reason === 'differs') {
    return `Refused: ${toolName} was called with "${outcome.arg}", but the gateway takes it from the connector's ` +
      `setting "${outcome.label}", which only the person sets. Call it again without "${outcome.arg}". ${tail}`;
  }
  const what = outcome.reason === 'unset'
    ? `the connector's setting "${outcome.label}" is empty`
    : `the connector's setting "${outcome.label}" ${outcome.problem}`;
  return `Refused: ${toolName} needs "${outcome.arg}", which the gateway takes from a setting only the person sets, and ${what}. ` +
    `Tell the person to fill in "${outcome.label}" in the connector's settings under **Connectors**. ${tail}`;
}
