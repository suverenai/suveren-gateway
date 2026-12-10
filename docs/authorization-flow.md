# Authorization Flow

## Overview

A mandate is created on the gateway page (or by the AI through `setup__create_mandate`, after a person approves) and involves three systems. Each handles different data according to the privacy model.

**Systems involved:**
- **Gateway page and control plane** — the person sets bounds, scope and intent; the control plane computes the hashes
- **Authority Server** — signs the mandate, stores bounds + hashes, enforces limits and signs a ticket before each consequential action
- **MCP Server** — stores the intent + scope locally (encrypted), serves tools to agents

**Privacy rule:** The Authority Server sees bounds (enforceable limits) and hashes. It never sees scope values or the intent in plaintext; the intent reaches it only encrypted for the team's approvers.

## Creating a mandate

The steps (`apps/control-plane/src/lib/mandate-ceremony.ts`; the sign page runs the same steps, `apps/ui/src/pages/AgentReviewPage.tsx` `handleCommit`):

1. Resolve the workspace (personal or team) and the profile
2. Check rights, bounds, scope, commitment mode and duration against the profile
3. Compute `bounds_hash`, `scope_hash` and the intent hash
4. Encrypt the intent for the team's approvers
5. `POST /api/as/mandate` — the Authority Server checks again (team authority, commitment modes, bounds against the profile, TTL) and signs the mandate under the person's account
6. Deliver the intent and scope to the MCP server, which stores them (encrypted at rest) and enables the gated tools

## What Goes Where

| Data | Gateway page | Authority Server | MCP Server |
|------|---------|-----|------------|
| Bounds (e.g. `amount_max`, daily limits) | Entered by the person | Stored, enforced before each ticket | Cached from the Authority Server |
| Bounds hash | Computed (SHA-256) | In the mandate | Verified by the gatekeeper |
| Scope (e.g. `currency`, allowed recipients) | Entered by the person | **Never sent** (hash only) | Stored locally, encrypted |
| Scope hash | Computed (SHA-256) | In the mandate | Verified by the gatekeeper |
| Intent | Written by the person | Hash, plus the text encrypted for approvers | Stored locally, encrypted |
| Mandate | Received from the Authority Server | Stored (Ed25519 signed) | Cached in memory |

## The mandate page

The profile defines the fields the page renders (`apps/ui/src/pages/GateWizardPage.tsx`, `AgentReviewPage.tsx`):

- **Scope and limits** — `boundsSchema` fields (sent to the Authority Server) and `scopeSchema` fields (stay local). Fields with an `enum` render as dropdowns.
- **Intent** — what the AI should achieve and why, in the person's words. The plaintext stays local.
- **Review & commit** — the commitment mode (automatic or review each action) and the duration, then **Sign mandate** (on an account with device keys: **Give this mandate**).

## Tool Execution (after a mandate exists)

When an agent calls a gated tool:

```
Agent calls tool (e.g. a payment tool)
  |
  v
Gateway builds the execution context
  - Maps tool arguments to execution fields (connector manifest, toolGating)
  - e.g. amount in cents / 100 -> amount, currency -> currency
  |
  v
Gatekeeper verifies locally
  - Ed25519 signature valid?
  - TTL not expired?
  - All required domains covered by a mandate?
  - bounds_hash and scope_hash match?
  - Scope constraints (e.g. currency, recipients) met?
  |
  v
Gateway requests a ticket from the Authority Server (pre-flight, fail-closed)
  - POST /api/as/ticket with the action, its action type and the execution context
  - Authority Server checks: per-action bounds (amount <= amount_max)
  - Authority Server checks: cumulative bounds (daily and monthly amounts, counts)
  - Authority Server checks: team limits, mandate not revoked or expired
  |
  v
Authority Server signs and returns the ticket
  |
  v
Gateway runs the tool on the connector
  |
  v
Result returned to agent
```

In review mode, the gateway first creates a proposal; the ticket is requested only after a person approves it.

If the Authority Server refuses (bounds exceeded, revoked) or is unreachable, the tool call is blocked. **No ticket, no execution.**

## What the Agent Sees

### Tier 1: Mandate Brief (loaded on connect)

One line per active mandate (`apps/mcp-server/src/lib/mandate-brief.ts`):

```
=== ACTIVE AUTHORITIES ===

[calendar@0.6] booking_daily_max:10 · lookahead_days_max:90 · booking_duration_max:240 · 0/10 daily · 7 gated tools · 41938 min remaining
  → list-authorizations(domain: "calendar") for intent & details
```

### Tier 2: list-authorizations (on demand)

The agent calls `list-authorizations(domain: "calendar")` to get full detail:
- Bounds with all parameters
- Live consumption (daily and monthly amounts and counts)
- The intent
- The tools and how their arguments are checked

## Revocation

A person can revoke a mandate at any time. After revocation:
- The Authority Server refuses to sign tickets under the revoked mandate (`MANDATE_REVOKED`)
- The next gated tool call is blocked
- No TTL waiting — revocation is immediate

## Login Re-sync

After an MCP server restart, a single sign-in through the control plane restores the full state:

1. The control plane pushes the Authority Server session + vault key to the MCP server
2. The control plane re-pushes all stored service credentials (e.g., Mollie access token)
3. The control plane triggers a gate re-sync — the MCP server re-fetches the mandates from the Authority Server for its stored gate entries

No need to re-create mandates or re-enter credentials.
