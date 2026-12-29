/**
 * Credentials the gateway keeps for itself, never for a connector (security review A1-1).
 *
 * The vault holds them beside the connector logins: `e2eKey` (the private key that reads proposal content wrapped to
 * this gateway), `ai-config` (the person's AI provider key) and the shared sign-in of a connector group (`sign-in:<id>`,
 * handed to the group's members merged, never under its own name). None of them may reach the MCP server's
 * credential map or a connector's environment: a connector with id `ai-config` (a company connector may use that id),
 * or an env mapping that names `e2eKey.privateKey`, would otherwise be handed them.
 *
 * Kept identical in apps/control-plane/src/lib and apps/mcp-server/src/lib.
 */
export const GATEWAY_OWN_CREDENTIALS: readonly string[] = ['e2eKey', 'ai-config'];
export const GROUP_CREDENTIAL_PREFIX_RESERVED = 'sign-in:';

/** Is `id` a credential name the gateway keeps for itself? Compared without case, so `e2ekey` or `AI-Config` count too. */
export function isGatewayOwnCredential(id: string): boolean {
  const l = id.toLowerCase();
  return GATEWAY_OWN_CREDENTIALS.some((n) => n.toLowerCase() === l) || l.startsWith(GROUP_CREDENTIAL_PREFIX_RESERVED);
}
