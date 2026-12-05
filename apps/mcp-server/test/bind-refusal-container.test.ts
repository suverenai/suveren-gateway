import { describe, it, expect } from 'vitest';
import { bindRefusal } from '../src/lib/agent-access';

describe('B6: a container needs a token on the MCP port', () => {
  it('refuses 0.0.0.0 in a container without a token', () => {
    expect(bindRefusal({ SUVEREN_BIND_HOST: '0.0.0.0', SUVEREN_CONTAINER: '1' })).toMatch(/SUVEREN_MCP_TOKEN/);
  });
  it('accepts it with a token, and a loopback bind needs none', () => {
    expect(bindRefusal({ SUVEREN_BIND_HOST: '0.0.0.0', SUVEREN_CONTAINER: '1', SUVEREN_MCP_TOKEN: 'x'.repeat(40) })).toBeNull();
    expect(bindRefusal({})).toBeNull();
  });
});
