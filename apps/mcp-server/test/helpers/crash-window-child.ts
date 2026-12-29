/**
 * The gateway side of the crash-window test (crash-window-recovery.test.ts), run as its own process so the test can
 * kill it for real. It runs one approved proposal through the real executeCommitted, with the real SPClient against
 * the test's Authority Server and the real execution journal in CRASH_DATA_DIR. The Authority Server kills this
 * process after it marked the proposal executed and before its ticket answer arrives.
 */
import { executeCommitted } from '../../src/tools/commitments';
import { ExecutionJournal, hashToolArgs } from '../../src/lib/execution-journal';
import { SPClient, type SPProposal } from '../../src/lib/sp-client';
import type { SharedState } from '../../src/lib/shared-state';
import type { IntegrationManager } from '../../src/lib/integration-manager';
import { ApprovedArgsStore } from '../../src/lib/approved-args-store';

const proposal = JSON.parse(process.env.CRASH_PROPOSAL!) as SPProposal;
const tool = JSON.parse(process.env.CRASH_TOOL!);
const sp = new SPClient(process.env.CRASH_AS_URL!, { maxAttempts: 1, delaysMs: [0] });
sp.setSessionCookie('Bearer crash-test');
// The sealed copy of the approved arguments, under the test's vault key (absent in a test double that predates it).
const approvedArgs = new ApprovedArgsStore(process.env.CRASH_DATA_DIR!);
if (process.env.CRASH_VAULT_KEY) approvedArgs.setVaultKey(Buffer.from(process.env.CRASH_VAULT_KEY, 'hex'));
const state = {
  spClient: sp,
  approvedArgs,
  cache: { getAllAuthorizations: () => [], getPublicKey: async () => process.env.CRASH_AS_KEY, getTrustedIssuer: async () => process.env.CRASH_AS_ISSUER },
  proposalSubmissions: {
    get: () => ({
      proposalId: proposal.id, tool: proposal.tool, toolArgsHash: hashToolArgs(proposal.toolArgs),
      executionContextHash: hashToolArgs(proposal.executionContext), authorizationId: proposal.authorizationId,
      profileId: proposal.profileId, submittedAt: Math.floor(Date.now() / 1000),
    }),
    record: () => {},
  },
  executionLog: { record: () => {} },
  executionJournal: new ExecutionJournal(process.env.CRASH_DATA_DIR!),
  archiveReceipt: async () => {},
} as unknown as SharedState;
const im = {
  getAllTools: () => [tool],
  // Never reached: this process dies before the ticket answer. If it were, the test would see it in the journal.
  callTool: async () => ({ content: [{ type: 'text', text: 'dispatched by the process that should have died' }] }),
} as unknown as IntegrationManager;

void executeCommitted(proposal, state, im).then(r => {
  console.log(JSON.stringify({ survived: true, r }));
  process.exit(0);
});
