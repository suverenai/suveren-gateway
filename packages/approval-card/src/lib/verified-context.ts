/**
 * The values the approval card shows and checks, verified on this computer (security review
 * 2026-12, A3-2).
 *
 * The card used the Authority Server's `executionContext` as it came: a compromised server could
 * show "amount 50, within the limit" beside sealed content that runs with 5000, and the signed
 * decision binds only the content hash. The phone rebuilt the context and refused a difference;
 * the gateway page did not.
 *
 * Now, as on the phone: the execution context is rebuilt from the opened content with the
 * mapping sealed in the card context (the gateway's own data, bound to this proposal's
 * fingerprint). A value the server carries that the rebuilt context contradicts is a mismatch:
 * nothing is approved. A value that cannot be rebuilt is not shown and not checked. A proposal
 * with no card context (older gateways, a v0.7 mandate) keeps the server's values: stated limit.
 */
import { mapExecutionArgs, type MappingValue } from '@hap/core/execution-mapping';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type VerifiedContext =
  | { status: 'verified'; executionContext: Record<string, string | number> }
  | { status: 'mismatch'; field: string }
  /** No card context to rebuild from: the server's values are all there is. */
  | { status: 'unverifiable' };

function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' || typeof b === 'number') {
    const x = Number(a);
    const y = Number(b);
    return Number.isFinite(x) && Number.isFinite(y) && x === y;
  }
  return String(a) === String(b);
}

/**
 * `carried`: the server's executionContext. `args`: the opened content. `context`: the opened card
 * context, or undefined when the proposal has none.
 */
export function verifyExecutionContext(
  carried: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
  context: unknown,
): VerifiedContext {
  if (!isObj(context) || !isObj(context.execution_mapping)) return { status: 'unverifiable' };
  let rebuilt: Record<string, string | number>;
  try {
    const input = isObj(context.completed_args) ? { ...args, ...context.completed_args } : args;
    rebuilt = mapExecutionArgs(
      context.execution_mapping as Record<string, MappingValue>,
      input,
      typeof context.submitted_at_ms === 'number' ? { nowMs: context.submitted_at_ms } : {},
    );
  } catch {
    return { status: 'mismatch', field: '(mapping)' };
  }
  const statics = isObj(context.static_execution) ? context.static_execution : {};
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(carried ?? {})) {
    if (v === null || v === undefined) continue;
    const expected = k in rebuilt ? rebuilt[k] : k in statics ? statics[k] : undefined;
    if (expected === undefined) continue; // cannot be rebuilt here: neither shown nor checked
    if (!same(v, expected)) return { status: 'mismatch', field: k };
    out[k] = typeof expected === 'number' || typeof expected === 'string' ? expected : String(expected);
  }
  return { status: 'verified', executionContext: out };
}
