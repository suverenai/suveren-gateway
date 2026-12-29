/**
 * Vault slot names the gateway uses for itself. None of them is ever a connector's credential: the MCP server does not
 * store one that is pushed under such a name, no connector may have such an id, and no connector entry may name one
 * (`e2eKey.privateKey` would hand the reading key, which opens approval proposals, to a connector; security review A5-4).
 *
 * The list is the control plane's slot names (apps/control-plane/src/lib/*: VAULT_SLOT, SLOT, ..._SLOT). Matched without
 * regard to case. Keep it in step when the control plane adds a slot.
 */
const RESERVED = [
  'e2eKey', 'deviceSigningKey', 'deviceCheckKey', 'deviceChain', 'devicePins', 'deviceLedger',
  'deviceRecoveryPending', 'deviceSetupPending', 'firstStartHandover', 'mandateGrants', 'phoneGives', 'teamTrust',
].map((n) => n.toLowerCase());

export function isReservedCredentialName(name: string | undefined): boolean {
  return typeof name === 'string' && RESERVED.includes(name.toLowerCase());
}
