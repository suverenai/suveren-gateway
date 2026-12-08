/**
 * A connector setting's declared `format` (manifest credential field), checked when the person saves it.
 *
 * Mirrors apps/mcp-server/src/lib/setting-args.ts `settingFormatProblem` — keep the two in step. The MCP server checks
 * the stored value again on every call that uses it (fail closed), so this check is for the person: a wrong value is
 * refused at the moment it is typed, not later when a call needs it.
 */

/** Why `value` is not a valid `format` value, or null when it is. */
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

type ManifestLike = {
  id?: unknown;
  credentials?: { fields?: Array<{ key?: unknown; label?: unknown; format?: unknown }> };
};

/**
 * The first incoming value that does not match its field's declared format, as a sentence naming the field by its
 * label, or null. An empty value is not checked here: it clears the setting, and a call that needs it is refused.
 */
export function settingFormatRefusal(name: string, incoming: Record<string, unknown>, manifests: unknown): string | null {
  const list = Array.isArray(manifests) ? (manifests as ManifestLike[]) : [];
  const manifest = list.find(m => m?.id === name);
  for (const f of manifest?.credentials?.fields ?? []) {
    if (typeof f?.key !== 'string' || typeof f.format !== 'string') continue;
    const v = incoming[f.key];
    if (typeof v !== 'string' || v.trim() === '') continue;
    const problem = settingFormatProblem(f.format, v.trim());
    if (problem) return `${typeof f.label === 'string' ? f.label : f.key} ${problem}.`;
  }
  return null;
}
