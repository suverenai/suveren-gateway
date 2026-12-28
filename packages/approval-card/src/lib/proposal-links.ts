/**
 * Inspection links on an approval card.
 *
 * The protocol is explicit that it "verifies commitment, not comprehension" —
 * it cannot check that the human understood what they approved. That honesty
 * puts the whole burden on the implementation: an approval screen showing only
 * an opaque identifier produces a signature, not a decision.
 *
 * A manifest declares link templates; arguments from the proposal are
 * substituted in. The engine learns no provider's URL shapes, exactly as with
 * environment names and query syntax.
 *
 * Who chooses where a link goes (security review 2026-12, finding 5b): the
 * manifest, never the AI. A link is a control on the approval card, and the AI
 * may never add a control that reaches the approver. So:
 * - the template's origin (scheme, host, port) is written out in the manifest
 *   (`https://github.com/{repo}`, never `{deployment_url}`);
 * - a placeholder may stand only in the path or the query, and is filled only
 *   from a BOUND argument: one the manifest maps into the signed ticket
 *   (`executionMapping`), so its value is checked against the mandate. An
 *   argument the AI is free to choose (`nonContentArgs`, anything unmapped)
 *   never fills a link;
 * - every value is URL-encoded, and the finished link must still have the
 *   template's own origin.
 * Anything else: no link. The manifest loader refuses a template that breaks
 * the first two rules (mcp-server manifest-loader.ts, `invalidProposalLinksReason`).
 */

export interface ProposalLink {
  label: string;
  /** `{arg}` placeholders, filled from the proposal's tool arguments. */
  template: string;
  description?: string;
}

export interface ResolvedLink {
  label: string;
  href: string;
  description?: string;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/**
 * The fixed origin a template starts with (`https://github.com`), or null when it
 * has none: another scheme, a placeholder or `@` before the path, or no host.
 */
export function templateOrigin(template: string): string | null {
  const m = /^(https?):\/\/([^/?#]*)/i.exec(template);
  if (!m) return null;
  const authority = m[2];
  if (!authority || /[{}@\\\s]/.test(authority)) return null;
  try {
    const u = new URL(`${m[1]}://${authority}`);
    return u.origin === 'null' ? null : u.origin;
  } catch {
    return null;
  }
}

/** The arguments a tool maps into the signed ticket: the only ones a link may use. */
export type BoundArgs = ReadonlySet<string> | readonly string[] | Record<string, unknown> | undefined | null;

/** A mapping that copies the value itself into the ticket (`"allowed_repos"`, `{ field }`), not a number derived from it. */
function copiesValue(m: unknown): boolean {
  if (typeof m === 'string') return m.length > 0;
  if (Array.isArray(m)) return m.length > 0 && m.every(copiesValue);
  return !!m && typeof m === 'object' && Object.keys(m).every(k => k === 'field') && typeof (m as { field?: unknown }).field === 'string';
}

function boundSet(bound: BoundArgs): ReadonlySet<string> {
  if (!bound) return new Set();
  if (bound instanceof Set) return bound;
  if (Array.isArray(bound)) return new Set(bound);
  // An executionMapping: only an argument whose own value goes into the ticket. A transform or divisor (a length, a day count)
  // checks a number derived from the value, which leaves the text itself free.
  return new Set(Object.entries(bound as Record<string, unknown>).filter(([, m]) => copiesValue(m)).map(([k]) => k));
}

/** A value as one path or query part: encoded, a `/` kept only in the path, never an empty, `.` or `..` step. */
function encodePart(value: string, inPath: boolean): string | null {
  try {
    if (inPath) {
      const segments = value.split('/');
      if (segments.some(s => s === '' || s === '.' || s === '..')) return null;
      return segments.map(encodeURIComponent).join('/');
    }
    return encodeURIComponent(value);
  } catch {
    // encodeURIComponent throws on a lone surrogate: no link, never a broken card.
    return null;
  }
}

/**
 * Fill templates from tool arguments, dropping any that cannot be fully and
 * safely resolved.
 *
 * Dropping rather than degrading is deliberate. A half-substituted link like
 * `https://github.com/{repo}` looks clickable and goes nowhere, and a broken
 * link on an approval screen teaches people to approve without clicking — the
 * precise habit this feature exists to prevent.
 *
 * `boundArgs`: the tool's `executionMapping` (or its argument names). A
 * placeholder naming any other argument drops the link.
 */
export function resolveProposalLinks(
  links: ProposalLink[] | undefined,
  toolArgs: Record<string, unknown>,
  boundArgs: BoundArgs,
): ResolvedLink[] {
  if (!links?.length) return [];
  const bound = boundSet(boundArgs);

  return links.flatMap(link => {
    if (typeof link?.template !== 'string' || typeof link.label !== 'string') return [];
    const origin = templateOrigin(link.template);
    if (!origin) return [];
    const queryAt = link.template.indexOf('?');
    let ok = true;
    const href = link.template.replace(PLACEHOLDER, (_m, key: string, offset: number) => {
      const value = toolArgs[key];
      if (!bound.has(key) || !(typeof value === 'string' || typeof value === 'number') || String(value) === '') { ok = false; return ''; }
      const part = encodePart(String(value), queryAt === -1 || offset < queryAt);
      if (part === null) { ok = false; return ''; }
      return part;
    });
    if (!ok || /[{}]/.test(href)) return [];
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch {
      return [];
    }
    // The finished link must still go where the manifest said.
    if (parsed.origin !== origin || parsed.username || parsed.password) return [];

    return [{ label: link.label, href, description: link.description }];
  });
}
