/**
 * The names of the tools the gateway itself registers (src/index.ts uses these constants; test/company-connector-unavailable.test.ts
 * checks that every tool the server offers without a connector prefix is listed here). A refused company connector's folder
 * may never be named to the AI when its name is one of these (company-connectors.ts `refusedByFolderName`).
 */
import { CALL_TOOL } from './guidance';

export const LIST_AUTHORIZATIONS_TOOL = 'list-authorizations';
export const CHECK_PENDING_MANDATES_TOOL = 'check-pending-mandates';
export const LIST_INTEGRATIONS_TOOL = 'list-integrations';
export const CHECK_PENDING_COMMITMENTS_TOOL = 'check-pending-commitments';

export const GATEWAY_TOOL_NAMES: readonly string[] = [
  LIST_AUTHORIZATIONS_TOOL, CHECK_PENDING_MANDATES_TOOL, LIST_INTEGRATIONS_TOOL, CHECK_PENDING_COMMITMENTS_TOOL, CALL_TOOL,
];
