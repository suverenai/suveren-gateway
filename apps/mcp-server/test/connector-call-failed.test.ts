import { describe, it, expect } from 'vitest';
import { actionRunUnknown } from '../src/lib/tool-proxy';
import { CONNECTOR_CALL_FAILED } from '../src/lib/integration-manager';

describe('N-22: a connector call that threw', () => {
  it('on an action that runs on its own, "unknown" is added once', () => {
    const r = actionRunUnknown({ content: [{ type: 'text', text: `${CONNECTOR_CALL_FAILED}connection closed` }], isError: true });
    expect((r.content[0] as { text: string }).text).toBe('The call to the connector failed: connection closed. Whether the action ran is unknown. Check with a read before you try again.');
  });
  it('a connector answer, a success and a read stay as they are', () => {
    const refusal = { content: [{ type: 'text', text: 'Quote Q-0001 is at revision 2' }], isError: true };
    expect(actionRunUnknown(refusal)).toBe(refusal);
    const ok = { content: [{ type: 'text', text: 'done' }], isError: false };
    expect(actionRunUnknown(ok)).toBe(ok);
    expect(CONNECTOR_CALL_FAILED).toBe('The call to the connector failed: ');
  });
});
