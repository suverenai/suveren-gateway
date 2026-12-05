/**
 * The control plane creates a mandate from an approved call only for a tool whose own gating declares `createsMandate`
 * (committed-mandate.ts). The declaration must survive the gating resolver, which copies fields one by one: a field it
 * does not copy is silently dropped, and every approved mandate is then refused ("not a tool that creates this kind of mandate").
 * Made-up built-in and tool names: nothing here depends on a real tool name.
 */
import { describe, it, expect } from 'vitest';
import { IntegrationManager, withoutBuiltinOnlyGating } from '../src/lib/integration-manager';
import { builtinText, type BuiltinIntegration } from '../src/lib/builtin-integration';

const handler = async () => builtinText('ok');
const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} }, handler });

function builtin(): BuiltinIntegration {
  return {
    id: 'widgetry',
    name: 'Widgetry',
    profile: 'zz-made-up/area@1.0',
    toolGating: {
      overrides: {
        make_one: { createsMandate: 'create', executionMapping: {}, staticExecution: { action_type: 'make' } },
        alter_one: { createsMandate: 'change', executionMapping: {}, staticExecution: { action_type: 'make' } },
        plain_write: { executionMapping: {}, staticExecution: { action_type: 'make' } },
      },
    } as unknown as BuiltinIntegration['toolGating'],
    tools: [tool('make_one'), tool('alter_one'), tool('plain_write')],
  };
}

describe('createsMandate survives the gating resolver', () => {
  const im = new IntegrationManager();
  im.registerBuiltin(builtin());
  const gatingOf = (n: string) => im.getAllTools().find((t) => t.namespacedName === `widgetry__${n}`)!.gating as { createsMandate?: string };

  it('a tool that declares it keeps it, with its kind', () => {
    expect(gatingOf('make_one').createsMandate).toBe('create');
    expect(gatingOf('alter_one').createsMandate).toBe('change');
  });

  it('a tool that does not declare it has none', () => {
    expect(gatingOf('plain_write').createsMandate).toBeUndefined();
  });
});

describe('a connector never carries createsMandate', () => {
  it('the connector gating loses the flag; everything else stays', () => {
    const g = { createsMandate: 'create', executionMapping: {}, staticExecution: { action_type: 'make' } };
    const out = withoutBuiltinOnlyGating(g) as Record<string, unknown>;
    expect(out.createsMandate).toBeUndefined();
    expect(out.staticExecution).toEqual({ action_type: 'make' });
  });
  it('no gating stays no gating', () => {
    expect(withoutBuiltinOnlyGating(null)).toBeNull();
  });
});
