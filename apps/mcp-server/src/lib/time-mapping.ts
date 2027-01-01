/**
 * Values the gateway computes from the call's own arguments, so the AI never states them (audit H3: the calendar's
 * duration and look-ahead used to be numbers the AI wrote). Three manifest declarations, all generic:
 *   - the time transforms of `executionMapping` (hap-core execution-mapping.ts) compute execution fields;
 *   - `completeArgs` reads the target record when a call carries only some of the arguments a transform needs;
 *   - `injectArgs` puts a computed execution field into the connector call under the argument name the connector requires.
 * Nothing here names a connector, tool, argument or field.
 */
import { MappingRefusal, mapExecutionArgs } from '@hap/core/execution-mapping';
import type { IntegrationManager, DiscoveredTool } from './integration-manager';
import { readPreview, mapPreviewArgs } from './preview';

export { MappingRefusal };

/**
 * The call's arguments, completed for the computation only: an argument of `completeArgs.args` the call leaves out is taken
 * from the target record, when the call carries at least one of them. The result is never sent to the connector.
 * Throws {@link MappingRefusal} when the record cannot be read (fail closed).
 */
export async function completeMappingArgs(
  integrationManager: IntegrationManager,
  tool: Pick<DiscoveredTool, 'integrationId' | 'gating'>,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const declared = tool.gating?.completeArgs;
  if (!declared) return args;
  const has = (a: string) => args[a] !== undefined && args[a] !== null;
  const missing = declared.args.filter(a => !has(a));
  if (missing.length === 0 || missing.length === declared.args.length) return args;
  const read = await readPreview(integrationManager, tool.integrationId, declared.tool, mapPreviewArgs({ args: declared.readArgs }, args));
  if (read.status !== 'ok') {
    throw new MappingRefusal(`this change moves only part of the time (${declared.args.filter(has).join(', ')}), and the existing record could not be read to work out the rest`);
  }
  let record: unknown = read.body.structured;
  if (record === undefined && read.body.text !== undefined) { try { record = JSON.parse(read.body.text); } catch { record = undefined; } }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new MappingRefusal('the existing record could not be read, so the rest of the time cannot be worked out');
  }
  const out = { ...args };
  for (const a of missing) {
    const v = (record as Record<string, unknown>)[a];
    if (v === undefined || v === null) throw new MappingRefusal(`the existing record has no "${a}", so the rest of the time cannot be worked out`);
    out[a] = v;
  }
  return out;
}

/** The AI-facing refusal for a {@link MappingRefusal} (Wording approved, 2026-12-05). */
export function mappingRefusalText(_toolName: string, reason: string, opts: { afterTicket?: boolean } = {}): string {
  const fix = `The event times are unclear (${reason}). Give start and end as full times with a time zone, like 2026-03-01T10:00:00+01:00.`;
  // After the ticket (the times are filled in just before the run): it was issued and counted (text round 2027-01-01).
  if (opts.afterTicket) return `${fix} Nothing ran. The ticket was already issued and stays counted against the mandate's limits. A corrected call is a new action and counts again.`;
  return `${fix} Nothing ran and no ticket was requested.`;
}

/**
 * The connector call with the declared `injectArgs` filled in from the execution fields the gateway computes from `args`
 * (the same mapping, the clock of the moment the call runs). Returns `args` itself when the tool injects nothing.
 * Throws {@link MappingRefusal}: a value that was valid when approved can no longer be computed.
 */
export function injectComputedArgs(
  tool: Pick<DiscoveredTool, 'gating'> | undefined,
  args: Record<string, unknown>,
  nowMs: number = Date.now(),
): Record<string, unknown> {
  const inject = tool?.gating?.injectArgs;
  if (!inject || Object.keys(inject).length === 0) return args;
  const computed = mapExecutionArgs(tool!.gating!.executionMapping ?? {}, args, { nowMs });
  const out = { ...args };
  for (const [arg, field] of Object.entries(inject)) {
    if (computed[field] === undefined) throw new MappingRefusal(`"${arg}" cannot be worked out from this call`);
    out[arg] = computed[field];
  }
  return out;
}
