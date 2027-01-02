# Suveren Gateway

> **HAP is the protocol. Suveren is an implementation of it.**
>
> The Human Agency Protocol (HAP) is an open-source protocol for bounded
> AI-agent authority. It defines the roles (**Authority Server**,
> **Gatekeeper**, **Executor**) and the concepts (profiles, mandates, bounds,
> scope, tickets). **Suveren** implements them: this repo is the **Gateway**,
> and [`suveren-authority-server`](https://github.com/suverenai/suveren-authority-server) is the **Authority
> Server**. The protocol is open — anyone can build their own compliant gateway.

This repository is the **Suveren Gateway** — Suveren's implementation of the HAP
**Gatekeeper + Executor** roles. It runs locally and verifies every tool call
against its authorization before the call reaches an external service. (The
`@hap/core` package inside this repo keeps its HAP name because it re-exports the
open protocol library, published on npm as `@humanagencyp/hap-core` — "HAP-compliant"
and spec references describe the open protocol, not the Suveren brand.)

Part of [suveren.ai](https://www.suveren.ai).

Let your AI agents act — within bounds you control.

The gateway runs on your machine, between your AI agents and the tools they use — payments, email, CRM, deployments, infrastructure. Your agents go through a local policy layer before reaching external services. No action that changes something runs without a ticket.

Works with any MCP-compatible agent. Define and authorize what they're allowed to do. Every action stays inside limits a person set, for a time they chose, under a mandate with an identifiable person behind it.

---

## What Suveren does not protect against

Suveren checks what the AI does through the gateway. It cannot see or stop anything the AI does another way. The main cases follow; the list is not complete.

- **Other access the AI has:** connectors, API keys, browser sessions, a terminal or screen control that the AI app has besides the gateway. Your IT removes them or confines the AI: [the setup guide](https://suverenai.github.io).
- **An AI or program that controls the computer** where the gateway runs: its screen, keyboard or command line. It can act as the person. Give such an AI its own computer, virtual machine or container.
- **What the AI does within the limits.** The AI can be wrong, and text it reads can steer it. Where a person set actions to run on their own, they run within the limits without asking anyone.
- **Where data goes after the AI reads it.** What the AI reads through the gateway goes to the AI and its provider. The limits set what it may read, not where it goes afterwards.
- **A wrong approval.** The person sees the action and its details before they approve. Suveren does not check whether the content is right. If they approve it, it runs.
- **Your own Authority Server.** Whoever controls it or its signing key can issue tickets. Protect it like any system that grants access.
- **A wrong setup.** The protection depends on how your IT sets it up: the rights of the service accounts, the locked AI app settings, the Authority Server address.

The software can have errors. It does not replace your own security measures. It comes under the Apache-2.0 licence, as it is, without warranty: [LICENSE](LICENSE). Your IT tests it and decides when it goes live.

## Automatic or Review

Set the threshold. Routine actions execute automatically within the bounds you defined. High-stakes actions pause for your review before the agent acts.

**Automatic** — You commit to specific bounds upfront: max amounts, allowed actions, time windows. The agent executes autonomously within those bounds. For each tool call the gateway checks the call against your mandate and asks the Authority Server for a **ticket**. The Authority Server signs the ticket before the call runs — no ticket, no execution.

**Review each action** — You define bounds but defer full commitment. When the agent proposes an action, you review it in the gateway UI — seeing exactly which tool and which arguments. You approve or reject. Execution only proceeds after your decision.

Both modes are bounded. In both, the Authority Server signs a ticket before the action runs — no ticket, no execution. The difference is whether you trust the bounds enough for autonomous execution, or want to review each action individually.

Start with every action on review and low limits. Switch an action to automatic only after people have seen it work correctly for a while. Suveren checks that an action is allowed, not that its content is right.

---

## How It Works

```
Human                                 AI Agent
  |                                       |
  | 1. Define bounds,                     |
  |    articulate direction,              |
  |    commit (or defer)                  |
  v                                       |
Authority Server                          |
  | 2. Sign mandate (Ed25519)             |
  v                                       |
Gateway                                   |
  |              3. Connect via MCP ----->|
  |              4. Tool call <-----------|
  |                                       |
  | 5. Fully committed:                   |
  |    Gatekeeper checks bounds, asks AS  |
  |    -> AS signs ticket, execute        |
  |                                       |
  |    Deferred commitment:               |
  |    -> proposal created                |
  |    -> human reviews in UI             |
  |    -> commit or reject                |
  |    -> on approval: AS ticket, execute |
```

The gateway never hands a credential to the AI. It acts within the bounds you set — high autonomy without losing accountability.

---

## What the Agent Sees

When an agent connects, it receives a compact authority brief — one line per active authorization, with its bounds, live consumption, the number of gated tools and the time left:

```
=== ACTIVE AUTHORITIES ===

[records@0.6] read_access:unlimited · delete_access:allowed · archive_access:allowed · write_daily_max:50 · 0/50 daily · 8 gated tools · 4700 min remaining
  → list-authorizations(domain: "records") for intent & details
```

No credentials. No signing keys. Just the scope of what the agent is allowed to do. The human's stated reason for granting it comes on request, with `list-authorizations`.

---

## Quick Start

Pick whichever fits — all three produce the same gateway. For company laptops managed by IT, use Option C.

Works with Suveren Authority Server 0.6.0 or later; 0.6.5 is recommended.

### Option A — Docker

Requires [Docker](https://docs.docker.com/get-docker/).

```bash
docker run -d --name suveren-gateway \
  -p 127.0.0.1:7400:3000 -p 127.0.0.1:7430:3030 \
  -v $HOME/.suveren:/app/data \
  -e SUVEREN_AS_URL="https://<your Authority Server>" \
  -e SUVEREN_MCP_TOKEN="$(openssl rand -hex 32)" \
  ghcr.io/suverenai/suveren-gateway
```

`SUVEREN_AS_URL` is the address of the Authority Server the gateway uses. There is no default.

Open `http://127.0.0.1:7400`. The MCP server is at `http://127.0.0.1:7430`. The container does not run without `SUVEREN_MCP_TOKEN`: your AI sends the same value as `Authorization: Bearer <token>` (read it back with `docker inspect suveren-gateway`). A connector that signs in with Google or LinkedIn then needs `http://127.0.0.1:7400/auth/oauth/<id>/callback` as its redirect address, not the `localhost` one its setup text names.

### Option B — npm

Requires [Node.js 22+](https://nodejs.org/).

If your Authority Server uses a certificate from your company's own authority: run `suveren-gateway config set ca-file <path to the certificate>` before the first start, or IT sets it centrally (CaFile).

```bash
npm install -g @suveren/gateway
suveren-gateway config set as-url https://<your Authority Server>   # once; there is no default
suveren-gateway start              # runs in foreground; Ctrl+C stops
# or
suveren-gateway start --detach     # runs in the background; data + logs in ~/.suveren/
suveren-gateway status             # check it's up
suveren-gateway stop               # stop a detached run
```

Run `suveren-gateway open`. It opens the gateway page with your setup code already filled in. The MCP server is at `http://localhost:3430`.

To upgrade later, run these two commands:

```
npm install -g @suveren/gateway@latest
suveren-gateway restart
```

(Written as two lines on purpose: `&&` is not a valid separator in Windows
PowerShell 5.1, which is what ships with Windows. Use `;` there if you want
them on one line.)

### Option C — Windows installer (company laptops)

For laptops managed by a company's IT: no admin rights, no Node.js and no access to the public npm registry needed. Every [GitHub Release](https://github.com/suverenai/suveren-gateway/releases) from 0.13.0 on carries:

| File | What it is |
|---|---|
| `suveren-gateway-<version>-windows-unsigned.msi` | Per-user installer: the gateway, its own Node.js and the tested connector versions — nothing is downloaded at runtime |
| `suveren-gateway-<version>-windows-signing-kit.zip` | The unpacked contents, the installer source and `build-signed.ps1`, so IT can sign every file with its own certificate and rebuild the `.msi` |
| `SHA256SUMS` | Checksums of both files |

**The installer is not signed by us.** IT checks where it comes from (`sha256sum -c SHA256SUMS` and `gh attestation verify <file> -R suverenai/suveren-gateway`, which shows the exact commit it was built from), signs it, and distributes it, e.g. with Intune. IT can preset the Authority Server, simulation mode, proxy and certificate centrally; the employee cannot change them, and updates come from IT. Step by step: [Windows IT guide](docs/windows-it-guide.md) · settings: [Managed settings](docs/managed-settings.md).

Open *Suveren Gateway* from the Start menu. It opens the gateway page with your setup code already filled in. The MCP server is at `http://localhost:3430`. The Authority Server's address: IT presets it (policy `AsUrl`), or it is given at install, `msiexec /i suveren-gateway.msi AS_URL=https://<your Authority Server>`, or in the "Gateway settings" page of a double-click install. There is no default. Other ports or another data folder: `msiexec /i suveren-gateway.msi PORT=3500 MCP_PORT=3530 DATA_DIR="D:\Suveren"`, or the same settings page — see the [IT guide](docs/windows-it-guide.md#authority-server-port-and-data-folder).

### First run

On a new install (npm or the Windows installer) the page leads you through the set-up, once per computer. It needs the address of your Authority Server first: until one is set, the page only says how to set it (`suveren-gateway config set as-url <address>`, then `suveren-gateway restart`), and the gateway signs nothing in. A certificate from your company's own authority is set before the first start: see [Option B — npm](#option-b--npm).

1. **Connect.** The button opens your Authority Server in your browser and links this computer's gateway to your account there.
2. **Set your unlock password.** After every restart the gateway is locked until you unlock it with this password; nothing stored on the computer can unlock it for you.
3. **Write down your master code.** It is shown only once. It gets you back in if you lose this computer or forget your password.
4. **Touch ID** (Mac) or **Windows Hello** (Windows): the page asks for it once. Your computer then confirms mandates and new devices with it. A computer without either uses the unlock password instead.
5. **The Suveren app** (optional): add your phone under **Devices**. The app runs at the second address your IT set up with the Authority Server. It shows your AI's requests on your phone, and you approve or reject them there.

Last way out, if both the unlock password and the master code are lost: `suveren-gateway stop`, then `suveren-gateway reset-data`. The old data is kept in a folder beside it, not deleted.

The Docker image still signs in with an API key, so it can't be used with an account that uses the phone or Touch ID.

### Ports and data folder

npm and the Windows installer default to port 3400 (app), 3430 (AI assistants) and the data folder `~/.suveren`. To change them for good — kept across restarts, upgrades and autostart:

```bash
suveren-gateway stop                          # if you started it with --detach
suveren-gateway config set port 3500
suveren-gateway config set mcp-port 3530
suveren-gateway config set data-dir /Volumes/Data/suveren
suveren-gateway config get                    # shows each value and where it comes from
suveren-gateway config unset port             # back to the default
```

Changing the data folder **does not move** existing data — copy the old folder yourself first if you want to keep it. After changing `mcp-port`, update the MCP address in every AI assistant you connected. Environment variables (`SUVEREN_CP_PORT`, `SUVEREN_MCP_PORT`, `SUVEREN_DATA_DIR`) still win over saved values; IT policy wins over both ([Managed settings](docs/managed-settings.md)).

### Connecting an MCP client

Every option exposes the same MCP transports — use the port from the option you chose (7430 for Docker, 3430 for npm and the Windows installer):

```
Streamable HTTP:  POST http://localhost:<port>/mcp
SSE transport:    GET  http://localhost:<port>/sse
```

### Local development

Running from source gives you hot-reload across all three services:

```bash
cd suveren-gateway
pnpm install
pnpm dev          # UI on :3401, control plane on :3402, MCP on :3431
```

See [`docs/development.md`](docs/development.md) for environment variables, testing, and per-service dev commands.

---

## Pinning the Authority Server's TLS certificate

Opt-in and off by default. It needs an Authority Server with a stable signing key.

The gateway already verifies the Authority Server can *sign* under the right key before it ever sends an API key or session cookie. What that alone does not cover: something sitting on the network path between the gateway and the Authority Server, presenting its own TLS certificate, that a locally-trusted CA (e.g. a custom `--ca-file`) would otherwise accept. TLS certificate pinning closes that gap by pinning the Authority Server's certificate public key (SPKI, SHA-256) — every connection after that must present the same key, or the gateway refuses it and locks.

**Pinning only protects from the moment the fingerprint has actually been checked over a second channel** — a phone call, a video call, a separate trusted connection. That is why enabling it requires `--expect-fingerprint`: not an optional confirmation step, but the check itself. Recommended: enable it once, right after pairing, from a network you already trust.

```bash
# Get the Authority Server's own fingerprint independently — ask the operator,
# or run this yourself on a trusted network:
openssl s_client -connect your-as-host:443 </dev/null 2>/dev/null \
  | openssl x509 -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256

# Compare it against what you were told out-of-band, THEN enable:
suveren-gateway config set pin-tls on --expect-fingerprint <the-sha256-you-just-confirmed>
suveren-gateway restart
```

A few things worth knowing before turning it on:

- **Certificate renewal with the SAME key keeps the pin working** — nothing to do. Renew with the same key where your tooling supports it (e.g. `certbot renew --reuse-key`).
- **A renewal under a NEW key locks the gateway** (`as-tls-mismatch`) until an operator re-pairs — this is deliberate fail-closed behavior, not a bug. Re-pairing means clearing `<dataDir>/as-pairing.json` and signing in again.
- Pinned connections trust Node's own bundled root certificates plus `--ca-file` / `NODE_EXTRA_CA_CERTS` — **not** your operating system's trust store.
- `suveren-gateway config set pin-tls off` disables enforcement at any time; the stored fingerprint stays on file, so turning it back on later with the SAME `--expect-fingerprint` value succeeds immediately (it is still required every time — stating it again is cheap, and the command refuses outright if it doesn't match what's on file).

See `suveren-gateway config help` for the full command reference.

---

## Behind a company proxy

On a company laptop that routes all internet traffic through an HTTP(S) proxy, the gateway needs two things: the proxy address, and — if that proxy does TLS inspection — the company's root certificate.

**The proxy.** Set the standard environment variables (upper or lower case both work) before starting the gateway, or save one with the CLI:

```bash
export HTTPS_PROXY=http://proxy.corp.example:8080
export HTTP_PROXY=http://proxy.corp.example:8080   # usually the same value
export NO_PROXY=internal.example.com               # optional: hosts to reach directly
suveren-gateway start

# or, to save it so every future start picks it up without re-exporting:
suveren-gateway config set proxy http://proxy.corp.example:8080
suveren-gateway restart
```

Every outbound call this applies to — the Authority Server, the update checker, and a remote AI assistant endpoint — honours the proxy. A loopback target (the control plane and MCP server talking to each other, or a local AI assistant such as Ollama) is **never** proxied, no matter what is set — a corporate proxy has no route back to the machine it's running on.

**TLS inspection.** Many corporate proxies intercept HTTPS by re-signing every certificate with their own root — that includes the Authority Server's. If you see a certificate error mentioning an untrusted issuer, trust the company's root the same way you would for a self-hosted Authority Server:

```bash
suveren-gateway config set ca-file /path/to/company-root-ca.pem
suveren-gateway restart
```

This works through the proxy exactly like it works directly — `--ca-file` applies to the certificate the gateway actually sees, proxied or not.

**The one combination that still refuses, on purpose:** [TLS pinning](#pinning-the-authority-servers-tls-certificate) (opt-in, off by default) together with a TLS-inspecting proxy. Pinning checks the certificate the gateway sees *through* the proxy — if that's the proxy's own re-signed one rather than the real Authority Server's, the pin will not match, and the gateway refuses the connection and says so, even with the company root trusted via `--ca-file`. That refusal is correct: ask network/IT to exempt the Authority Server's host from TLS inspection, the same request you'd make for any pinned certificate on that network.

**On a company-managed machine, IT can set the proxy centrally** instead of relying on `HTTPS_PROXY` being exported in every shell — see [Managed settings](docs/managed-settings.md). A policy-set `Proxy` (Windows registry or a JSON policy file) **overrides** an already-set `HTTP_PROXY`/`HTTPS_PROXY` rather than merely filling it in, and `config set proxy` / `--proxy` refuse with "set by your IT" when it's locked. A loopback target is still never proxied, regardless.

---

## Simulation mode — block every real system

A mandate is bound to a *profile* (e.g. "sales"), not to a specific connector. If a real
connector (e.g. a live ERP account) and a simulated one (the built-in ERP/CRM/email
simulators) share a profile on one gateway, a mandate meant only for testing also
authorizes the real connector — nothing about the mandate says which one it's for.

Simulation mode closes that gap gateway-wide: turn it on and **every connector without a
manifest `simulation` marker is refused to even start** (the built-in ERP, CRM, and email
simulators all declare one; a connected Gmail or live ERP account does not), and every
connector that does declare one has its mode forced to `simulation`, overriding whatever
credential value is on file. Mandates and profiles are completely unaffected, and the
Authority Server never learns this is on — it's a purely local, gateway-side switch.

```bash
# Start fresh with real systems blocked:
suveren-gateway start --simulation

# Or flip it on an existing install (takes effect on the next start/restart):
suveren-gateway simulation on
suveren-gateway restart

# Check the mode (the SAVED setting and, if the gateway is running, the LIVE one):
suveren-gateway simulation status

# Turning it off makes real systems reachable again, so it requires typed
# confirmation (or --confirm live for scripts) — turning it ON does not:
suveren-gateway simulation off
suveren-gateway restart
```

`suveren-gateway status` also shows the current mode. See `suveren-gateway simulation help`
for the full command reference.

---

## Technical Documentation

| Document | Contents |
|---|---|
| [Architecture](docs/architecture.md) | System overview, services, data storage, project structure |
| [Authorization Flow](docs/authorization-flow.md) | Data flow, gate wizard, tool execution, agent context |
| [Security Model](docs/security.md) | Enforcement layers, verification, encryption, fail-closed design |
| [Give the AI its own place](docs/sandbox.md) | A container with one door: an AI with a terminal reaches the gateway and its AI provider, nothing else |
| [Development](docs/development.md) | Local setup, env vars, Docker, testing |
| [Windows IT guide](docs/windows-it-guide.md) | Verify, sign and distribute the Windows installer; network and updates |
| [IT settings: a guide](docs/it-settings-guide.md) | For IT: where the settings file goes, an example per system, how to check it |
| [Managed settings](docs/managed-settings.md) | Settings IT presets and locks (registry or policy file) |

---

Protocol specification: [humanagencyprotocol.org](https://humanagencyprotocol.org)

## License

Apache-2.0 — see [LICENSE](LICENSE).
