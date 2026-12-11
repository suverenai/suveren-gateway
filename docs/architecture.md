# Architecture

## System Overview

The Suveren Gateway is a local runtime that sits between AI agents and external tools. It enforces human-defined authorization bounds on every tool call through cryptographic verification and tickets the Authority Server signs before each consequential call.

```
Human (Browser)                              AI Agent (MCP client)
      |                                             |
      v                                             v
+----------------+                          +----------------+
| Control Plane  |--- /internal/* --------->| MCP Server     |
| :3400          |   (loopback + secret)    | :3430          |
|                |                          |                |
| - Sign-in      |                          | - Gatekeeper   |
| - UI (React)   |                          | - Tool proxy   |
| - Vault        |                          | - Mandate cache|
| - AS proxy     |                          | - Gate store   |
| - Gate content |                          | - Exec. log    |
+----------------+                          +----------------+
      |                                        |         |
      v                                        |         v
+------------------+   ticket requests         |  +----------------+
| Authority Server |<--------------------------+  | Connectors     |
| Mandate + ticket |                              | (MCP servers,  |
| signing,         |                              |  stdio)        |
| revocation       |                              |                |
+------------------+                              +----------------+
```

## Runtime Services

| Port | Service | Package | Responsibility |
|------|---------|---------|----------------|
| **3400** | Control Plane | `apps/control-plane` | Serves UI, handles sign-in, proxies Authority Server requests, manages vault and gate content, forwards credentials to MCP |
| **3430** | MCP Server | `apps/mcp-server` | Gatekeeper verification, tool proxy, ticket requests, mandate cache, gate store, execution log, agent context |
| — | hap-core | `packages/hap-core` | Thin re-export of the npm package `@humanagencyp/hap-core` (types, bounds/scope hashing, mandate verification, gatekeeper) |

## Internal Communication

The control-plane communicates with the MCP server via loopback-only HTTP endpoints. The main ones (full list in `apps/mcp-server/bin/http.ts`):

| Endpoint | Direction | Purpose |
|----------|-----------|---------|
| `POST /internal/configure` | CP -> MCP | Push session cookie + vault key |
| `POST /internal/gate-content` | CP -> MCP | Push gate content + scope (encrypted storage) |
| `POST /internal/resync-gates` | CP -> MCP | Re-sync all stored gates with the Authority Server's mandates |
| `POST /internal/service-credentials` | CP -> MCP | Push decrypted service credentials (e.g., Mollie access token) |
| `POST /internal/add-integration` | CP -> MCP | Start a connector |
| `DELETE /internal/remove-integration/:id` | CP -> MCP | Stop a connector |
| `GET /internal/integrations` | CP -> MCP | List running connectors |

These endpoints are restricted to `127.0.0.1` / `::1` and require the internal secret (header `x-internal-secret`), which the supervisor (`bundle/server.js`) hands to both services. In Docker, both services run in the same container.

## Data Storage

| What | Location | Encrypted | Persists |
|------|----------|-----------|----------|
| Gate content (the intent) | `~/.suveren/gates.json` or `gates.enc.json` | Yes (with vault key) | Yes |
| Execution log (tool call history) | `~/.suveren/execution-log.json` or `.enc.json` | Yes (with vault key) | Yes |
| Connector configs (Mollie, etc.) | `~/.suveren/integrations.json` | No | Yes |
| Service credentials (API keys) | `~/.suveren/vault.enc.json` | Yes (device-key gateways: vault key wrapped under the unlock password, Touch ID on macOS if turned on; older gateways: PBKDF2 from the API key) | Yes |
| Mandate cache | In-memory | No | No (re-synced on login) |
| Scope values | In gate store | Yes (with vault key) | Yes |
| Organization context | `~/.suveren/context.md` | No (user-maintained) | Yes |

## Bounds and Scope

**Bounds** (`boundsSchema` in the profile) — enforceable limits:
- Sent to the Authority Server, which enforces them (cumulative ones included) before it signs a ticket
- Contains: `profile`, numeric `_max` limits, access levels such as `read_access`
- Hashed as `bounds_hash` in the mandate

**Scope** (`scopeSchema` in the profile) — local constraints:
- **Never sent to the Authority Server** — only `scope_hash` leaves local custody
- Contains values such as `currency`, allowed recipients or domains
- Stored locally in the gate store, encrypted at rest
- The gatekeeper verifies `scope_hash` and enforces the scope locally

## Profiles

Profiles (the `hap-profiles` repository) define what a mandate controls. Each profile has:
- `boundsSchema` — fields the Authority Server enforces
- `scopeSchema` — fields the gatekeeper enforces locally
- `executionContextSchema` — the values a tool call is checked with
- `requiredGates`, `ttl`, `content_binding`

### Tool Gating

How a connector's tools map onto a profile lives in the connector's manifest (`content/integrations/<id>.json`), field `toolGating`: a `default` entry and per-tool `overrides`. Each maps tool arguments to execution-context fields (`executionMapping`, `staticExecution`); reads are marked `category: "read"`.

## Agent Context (Two-Tier Model)

### Tier 1: Mandate Brief

Loaded as MCP `instructions` when the agent connects (`apps/mcp-server/src/lib/mandate-brief.ts`). One line per active mandate:

```
[calendar@0.6] booking_daily_max:10 · lookahead_days_max:90 · booking_duration_max:240 · 0/10 daily · 7 gated tools · 41938 min remaining
  → list-authorizations(domain: "calendar") for intent & details
```

### Tier 2: list-authorizations

On-demand detail per domain. Returns: full bounds, live consumption, gate content (including the intent), and the tools with their execution mappings.

This prevents wasting context tokens on domains irrelevant to the current task.

## Project Structure

```
suveren-gateway/
+-- apps/
|   +-- control-plane/          # Admin server (:3400): sign-in, vault, Authority Server proxy, device keys
|   |   +-- src/index.ts        # Express server
|   |   +-- src/routes/         # e.g. auth.ts, vault.ts
|   |   +-- src/lib/            # e.g. mcp-bridge.ts, vault.ts, claude-desktop-extension.ts
|   +-- mcp-server/             # MCP server (:3430)
|   |   +-- bin/http.ts         # Express server, SSE + Streamable HTTP, /internal/* endpoints
|   |   +-- src/tools/          # list-authorizations, check-pending-mandates, check-pending-commitments, list-integrations (call-tool is in src/index.ts)
|   |   +-- src/lib/            # e.g. gatekeeper.ts, tool-proxy.ts, sp-client.ts (Authority Server client),
|   |                           #   gate-store.ts, execution-log.ts, mandate-brief.ts, integration-manager.ts
|   +-- ui/                     # React gateway page (built, served by the control plane)
|   +-- approve/                # The phone app (app.suveren.ai)
+-- packages/
|   +-- hap-core/               # Thin re-export of @humanagencyp/hap-core (npm)
|   +-- approval-card/          # Approval card + proposal decryption, shared by ui and approve
|   +-- pairing/                # Phone pairing and change confirmation, shared by approve and control plane
|   +-- unlock-helper/          # Client for the Touch ID / Windows Hello unlock helper
+-- content/integrations/       # Connector manifests
+-- bundle/                     # The npm package: CLI (bin/suveren-gateway.js) and supervisor (server.js)
+-- docs/                       # This documentation
+-- Dockerfile                  # Multi-stage build, tini for PID 1, starts bundle/server.js
+-- docker-compose.yml          # Single-container deployment
```
