# Managed settings (IT policy)

Lets a company's IT preset gateway settings centrally so an employee cannot
change them locally. This is the reference for the mechanism; the full IT
setup guide (Windows installer track) links here rather than duplicating it.

## Policy sources, highest precedence first

1. **Windows registry** — `HKLM\SOFTWARE\Policies\Suveren\Gateway`, then
   `HKCU\SOFTWARE\Policies\Suveren\Gateway` (HKLM wins over HKCU). Read with
   `reg.exe`. Where `reg.exe` gives no sure answer — for example because IT
   disabled registry tools (`DisableRegistryTools`) — the key is read with
   Windows PowerShell 5.1 instead
   (`<Windows>\System32\WindowsPowerShell\v1.0\powershell.exe`); standard
   users must be allowed to run it. Either way, "the key does not exist"
   counts only when its parent key is readable and does not list it. Skipped
   on non-Windows.
2. **A JSON policy file**:
   - Windows: `C:\ProgramData\Suveren\gateway-policy.json` (the `ProgramData`
     folder on the drive Windows is installed on). Create the `Suveren` folder
     as administrator; standard users must not be able to write to it.
   - macOS: `/Library/Application Support/Suveren/gateway-policy.json`
   - Linux: `/etc/suveren/gateway-policy.json`

**On Windows** the gateway asks the kernel where Windows is installed
(`\\?\GLOBALROOT\SystemRoot`), never the `SystemRoot`, `SystemDrive`, `windir`
or `ProgramData` variables, and runs `reg.exe` and `powershell.exe` by their
full paths in that folder.

**When the gateway stops.** Only "the key does not exist" or "the file does
not exist" counts as no policy. The gateway stops if:

- neither `reg.exe` nor PowerShell can read the key (for example PowerShell is
  also blocked by AppLocker or WDAC, or does not answer within 60 seconds);
- the Windows folder cannot be determined;
- the policy file cannot be checked (for example a folder this account may
  not open);
- a policy value or the policy file is invalid.

**Values.** Use `REG_SZ` or `REG_DWORD`. Do not use variables in policy values.

**Node.js settings.** Where any policy is set, the gateway does not run while
`NODE_OPTIONS` is set. Its own processes never receive `NODE_OPTIONS`,
`SSL_CERT_FILE`, `SSL_CERT_DIR` or `NODE_COMPILE_CACHE`.

**Where connectors, profiles and guides come from.** Where any policy is set,
the gateway ignores these environment variables and says so once in its log:
`SUVEREN_MANIFESTS_DIR`, `SUVEREN_PROFILES_DIR`, `SUVEREN_BUILTIN_GUIDES_DIR`,
`SUVEREN_GUIDES_DIR`, `SUVEREN_CONNECTOR_LOCK_DIR`,
`SUVEREN_ALLOW_CUSTOM_CONNECTORS`, `HAP_UI_DIST` (the gateway page),
`SUVEREN_MCP_INTERNAL_URL` and `SUVEREN_CP_INTERNAL_URL`. Connectors, profiles, guides and the gateway page then come
only from the install itself (and from `ConnectorsDir`, below), and its own
processes never receive these names.
Without a policy they work as before (development, tests, Docker). When the MCP server is started on its own under a
policy, `SUVEREN_PROFILES_DIR`, `SUVEREN_CONNECTOR_LOCK_DIR`, `SUVEREN_BUILTIN_GUIDES_DIR` and `SUVEREN_GUIDES_DIR` count only
if the folder passes the same check as `ConnectorsDir` below (owned by the system, system-owned parents, not changeable
by the gateway's user); otherwise the MCP server ignores them and says so in its log.
`SUVEREN_INTEGRATIONS_DIR` (the folder connector programs are installed into)
is not affected.

**A person's saved settings** (port, data folder, in
`HKCU\Software\Suveren\Gateway`) are read the same way as IT's policy. If
they cannot be read, the gateway stops instead of starting with the defaults.

Registry value names = JSON file keys (PascalCase):

| Key | Type | Meaning |
|---|---|---|
| `AsUrl` | string | Authority Server URL |
| `CaFile` | string | Path to your company CA, **added** to the CAs the gateway already trusts (for Node and for npm when it installs connectors). Replaces none of them, so it works for a CA that signs only your Authority Server and for a proxy CA that re-signs public sites |
| `PinTls` | DWORD 0/1 or boolean | TLS certificate pinning |
| `Proxy` | string | Corporate HTTP(S) proxy (`http://` or `https://`) |
| `NoProxy` | string | Hosts to bypass the proxy for (same grammar as `NO_PROXY`) |
| `Simulation` | DWORD 0/1 or boolean | Simulation mode (blocks real connectors) |
| `InstallMethod` | string | Only `"managed"` is recognized |
| `Port` | DWORD or string | Gateway port (1024–65535) |
| `McpPort` | DWORD or string | Port AI assistants connect to (1024–65535, ≠ `Port`) |
| `DataDir` | string | Data folder — a full path. Changing it does not move existing data |
| `Team` | string | Binds this gateway to one team — an **id**, never a name (see below) |
| `AppOrigin` | string | Where people open the phone app for your own Authority Server: a bare `https://host` address (`http://` only for localhost). The Devices page names it when someone adds a phone. Without it, a company server shows no address. The Authority Server never supplies it, so a changed server cannot send people to another app. Also saved with `suveren-gateway config set app-origin <url>`, or set with `SUVEREN_APP_ORIGIN`; this key beats both |
| `ConnectorsDir` | string | The folder with the company's own connectors — a full path (see below). Policy only |
| `ConnectorFingerprints` | string | One program fingerprint per company connector, as `suveren-gateway check-manifest --fingerprints` prints it. A company connector without one is refused (see [connector-fingerprints.md](connector-fingerprints.md)). Policy only |

### `ConnectorsDir` — the company's own connectors

The folder IT puts the company's own connectors in: one sub-folder per connector, each with a `manifest.json` and the
connector's program. The gateway loads them on top of the connectors it ships and treats them the same: the same
limits, tickets and approvals. The guide for the person who writes one is
[connect-your-own-system.md](connect-your-own-system.md).

- **Policy only.** There is no environment variable, command-line option or saved setting for it, and the test switches
  for the policy file (`SUVEREN_POLICY_FILE`, ...) do not set it either: only the registry and the system's policy
  file do. Where no policy sets it
  (a personal install, a development stack) the gateway loads no company connectors.
- **Only IT can change the folder.** The folder, every folder above it, every connector folder and every file must be
  owned by the system (root on macOS and Linux; Administrators, SYSTEM or TrustedInstaller on Windows). At every start and
  again right before each connector starts, the gateway also tries to create a file in each of those folders and to open each file
  for writing. If the gateway's own user can, or the owner is anyone else, the folder (or that connector) is refused and the
  connectors page says why. A folder that does not exist is refused, and so is a folder whose path contains a link or
  whose connector folder is a link. On macOS use `/Library/Application Support/Suveren/connectors`, not `/etc/...`: `/etc` is a link to `/private/etc` there. On Windows put the folder under `C:\Program Files\Suveren\connectors`, not under
  `C:\ProgramData`: standard users may create files in ProgramData, so the check would refuse it. The user the gateway runs as must not be an
  administrator. On macOS and Linux these are the operating system's real answers. On Windows the owner is read with
  PowerShell from the security descriptor text (no .NET calls, so it also works in Constrained Language mode) and the write attempts go through the access list; none of this has been verified on a managed
  Windows laptop yet. Run `suveren-gateway check-manifest` there once as a standard user before a rollout.
- **What is checked.** Every check a shipped manifest passes, and: `manifestVersion` ("1" when absent) is a version the gateway reads; the id is the folder's name and is not the id of a
  shipped connector (the shipped one wins); only profiles the gateway ships, named by their full id; no `oauth` and no `report`; no program environment that changes how a program loads (`NODE_OPTIONS`, `LD_PRELOAD`, ...); the id is not one of Suveren's own tool groups (`setup`, `report`); the start command is
  a file inside the connector's own folder, or `node` with a script inside it (the gateway runs it with its own Node);
  no `npmPackage` (nothing is downloaded); no `personalDefault`, `replaces` or `mcp.passEnv`; every tool has an entry of its own, and a tool marked as a
  read whose name does not start with a reading word (get, list, find, search, read, show, count, check, export), or contains a word that says a change or joins two steps (and, or, then, to), is
  refused unless the manifest states why in `readReason`.
- **Program fingerprints.** IT records one fingerprint per connector in `ConnectorFingerprints`; see
  [connector-fingerprints.md](connector-fingerprints.md).
- **A refusal is visible.** The connectors page lists what was not loaded and why; a loaded connector says "Added by
  your company". The AI no longer sees its tools.
- **Where it can be tested before a rollout.** `suveren-gateway check-manifest <file|folder>` runs the same checks and
  exits 1 when something would be refused, the folder checks included (run it as the user the gateway runs as;
  `--as-it` treats "this user can change it" as a note for an administrator, `--manifest-only` leaves the folder checks out). `--as-it` also checks that only administrators can change IT's policy file. If anyone else can, it says so and stops. Run it again with each new gateway version before you roll that version out:
  a newer gateway may add a check.
- **What it does not do.** It does not check that the manifest is right (a change marked as a read with a harmless name
  runs without a ticket) or that the program is honest. With a recorded fingerprint, the gateway refuses a connector whose
  program has changed since IT recorded it. It does not help on a computer without IT policy, or against someone who can change the gateway's own files.
- **Updates.** The folder is outside the gateway's install folder and outside the person's data folder, and the policy key
  stays. A gateway update leaves them as they are.

### `Team` — binding a managed gateway to one team

WS4 (work-plan "Added 2026-10-11 — an account is Personal OR in one team"):
every account is Personal or in exactly one team at a time (never both). This
key locks a managed gateway to one of those teams by **id** — team NAMES are
not unique across accounts, so a name could silently match the wrong team on
a different customer's Authority Server.

- Sign-in (`POST /auth/login`) is refused — before the vault stores
  anything — unless the signing-in account's ACTIVE workspace is exactly
  this team: `GET /api/groups/me` on the Authority Server, compared by id.
  The refusal names the team and the account: *"This gateway is set up by
  your IT for team \<id\>. The account \<email\> is not in this team. Sign
  in with your team account, or ask your IT."*
- With device keys the same check runs when the session is established
  (Connect, and unlock after a restart), before the session is kept
  (`lib/device-session-establish.ts`). An account in another team locks the
  gateway at once; a check that cannot be made refuses the sign-in.
- While signed in, a periodic check (every 5 minutes; immediately after any
  team-membership action made through this gateway's own `/api/groups/*`
  proxy — join, leave, create, admin actions) re-reads the same fact. If the
  account has left or been removed from the team, the gateway locks itself
  — same mechanism as a session ending (`lockedReason: "managed-wrong-team"`
  on `/health`), not a silent no-op.
- The check is deliberately asymmetric: at sign-in, any failure to even
  perform the check (Authority Server unreachable) also refuses — nothing
  has been granted yet, so this file's usual "fail closed before a session
  exists" rule applies. The PERIODIC check, once already signed in, fails
  OPEN on a transient network error instead — a brief outage must not lock
  a working session; only a confirmed mismatch does. See
  `apps/control-plane/src/lib/managed-team.ts`.
- There is no `config set team` / `config get team` write path — like
  `InstallMethod`, this is IT-only. `config get` (bare, or `config get
  team`) shows the id with `(set by your IT)` when locked, and says nothing
  about `team` at all when unmanaged.

`Port`, `McpPort` and `DataDir` are read by the CLI and `bundle/server.js`
only (see `bundle/lib/install-settings.mjs`), which pass the result to the
control plane and MCP server as `SUVEREN_CP_PORT` / `SUVEREN_MCP_PORT` /
`SUVEREN_DATA_DIR`. Unlocked, the same three are saved per user by the
Windows installer (`PORT` / `MCP_PORT` / `DATA_DIR`) or `config set
port|mcp-port|data-dir` — in `HKCU\Software\Suveren\Gateway` on Windows,
`~/Library/Application Support/Suveren/gateway.json` on macOS,
`~/.config/suveren/gateway.json` on Linux.

A key present in **either** source is **locked**. No CLI flag, environment
variable or saved setting changes it. This stops changes made by the person
using the gateway. It does not stop someone who can run programs of their own
on that computer: they could start a changed copy of the gateway. Against
that, IT blocks unapproved programs, and the Authority Server's own checks
still apply.

Where IT has set a policy, the gateway also ignores the environment variables
that would loosen it: `http_proxy`/`https_proxy` and `NO_PROXY`/`no_proxy`
when `Proxy` is locked (unless IT sets `NoProxy`), an own
`NODE_EXTRA_CA_CERTS` when `CaFile` is locked, and
`NODE_TLS_REJECT_UNAUTHORIZED` whenever any key is locked.

What IT policy does not take from the environment: some settings stay the
person's even under IT policy, because they come from the environment the
gateway starts in. They are the variables the person (or a program running as
the person) sets before the gateway starts, unless a key above locks them. Among
them: the internal secret
(`SUVEREN_INTERNAL_SECRET`, which then opens the gateway's `/internal` routes
to any program that knows it), a named first-start code
(`SUVEREN_FIRST_START_CLAIM`), device keys switched off
(`SUVEREN_DEVICE_KEYS=off`), the listen address (`SUVEREN_BIND_HOST`), the
accepted host names (`SUVEREN_ALLOWED_HOSTS`), the connector install folder
(`SUVEREN_INTEGRATIONS_DIR`, with `SUVEREN_OFFLINE`), and a CA file or proxy
when `CaFile` or `Proxy` is not locked. IT that needs them fixed should
control how the gateway is started. The gateway's processes carry them in
their environment (the internal secret only the supervising process; its two
halves get it over a pipe), and other programs of the same user can read a
process's environment.
They are the person's, like their shell profile: someone who can set them
can also start a changed copy of the gateway (above). Test stacks and
rehearsal copies rely on several of them.

## Overall precedence

```
IT policy  >  env var  >  saved config.json  >  installer setting  >  built-in default
```

The Authority Server has no built-in default: with none set the gateway starts
unconfigured and refuses sign-in and Connect (`as_not_configured`). Set it with
the `AsUrl` policy key, the installer's `AS_URL`, or `config set as-url`.

A policy value is validated with the exact same rules as `config set` (e.g.
`AsUrl` must be `https://`, or `http://localhost`/`http://127.0.0.1`) —
an invalid policy value makes every process refuse to start, loudly, naming
the key, the bad value, and which source it came from (registry hive or file
path). This is deliberate: an IT-pushed typo must be obvious immediately,
not silently ignored.

**`Proxy`/`NoProxy` are the exception to "env var ranks above policy only in
the other direction":** every other locked key has no env-var tier to begin
with (an operator doesn't typically export `SUVEREN_AS_URL` by accident), but
a corporate laptop very often already has `HTTP_PROXY`/`HTTPS_PROXY` set —
and on Windows, the proxy usually lives in *system settings*, not an
employee's shell at all. So `Proxy`/`NoProxy`, when locked, **override** an
already-set `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` rather than merely
out-ranking a saved `config set proxy` — see `bundle/server.js`. A loopback
target (the control plane ↔ MCP server, or a local AI assistant) is still
never proxied, regardless of any of this — see `proxy-env.ts` in both apps.

## Where this is enforced

Three mirrored implementations (no shared runtime package between the CLI
and the two apps — see `bundle/lib/config.mjs`'s doc comment for the
established pattern):

- `bundle/lib/policy.mjs` (+ `policy.d.mts`) — used by the CLI
  (`bundle/bin/suveren-gateway.js`) and `bundle/server.js`
- `apps/mcp-server/src/lib/policy.ts`
- `apps/control-plane/src/lib/policy.ts`

Wired into every settings resolver: `resolveAsUrl`, `resolveCaFile`,
`resolvePinTls` (`as-config.ts` / `config.mjs`), and `resolveSimulation` /
`isSimulationMode` (`config.mjs` / `simulation-mode.ts` in both apps).
`Team` is read directly where it's used — `routes/auth.ts` (sign-in) and
`lib/managed-team.ts` (the periodic check) — rather than through a
resolver, since it has no env/CLI-flag/saved-config tier to merge with (an
IT policy is the only place it can ever come from).

## What the employee sees

- `suveren-gateway config get` shows `(set by your IT)` next to a locked
  value.
- `suveren-gateway config set as-url|ca-file|pin-tls …` and
  `suveren-gateway simulation on|off` refuse outright on a locked key,
  naming the policy value, before any validation or write.
- The control-plane's `/health` reports `policyLocked` (an array of locked
  setting keys) and, for a managed install, `installMethod: "managed"`.
  A managed install checks for no updates: it asks no registry, reports no
  update and shows no update banner, since IT brings new versions. `/as-pairing` reports
  `asUrlLockedByPolicy` / `pinTlsLockedByPolicy` for the Settings page.
- A managed gateway with `Team` set refuses sign-in for any account not in
  that team, and `/health`'s `session.lockedReason` reports
  `"managed-wrong-team"` if the signed-in account leaves/is removed while
  signed in — see the `Team` section above.

## Install method

An install counts as `managed` when either is true:

- env var `SUVEREN_INSTALL_METHOD=managed`
- policy `InstallMethod=managed`

This pre-empts every other detection (`apps/control-plane/src/lib/install-method.ts`),
including the Windows installer's own marker: without the policy, a gateway
installed with the `.msi` reports `msi` and shows a red "Download installer"
banner meant for people who installed it themselves. `managed` and `msi`
check the same release versions as `npm`; only the banner differs.

## Test-only env vars — never set these in production

These three count **only on a machine without IT policy** (no policy file at
the system place, no registry key). Wherever IT has set a policy, the gateway
reads exactly that policy, ignores all three, and says so in one line on
stderr. Gateways up to 0.52.1 honoured them always.

- `SUVEREN_POLICY_FILE` points the gateway at another policy file. Used by
  the unit tests, Rehearsal and suveren-e2e.

- `SUVEREN_POLICY_REGISTRY=off` disables the registry source entirely
  (returns nothing, without even spawning `reg`). Set globally for every
  test file via each app's `vitest.setup.ts`, so a real IT policy already
  present on the machine running the suite — or another workspace package's
  test writing to the registry at the same time, since `pnpm -r test` runs
  every package in parallel — cannot change what a unit test observes.
- `SUVEREN_POLICY_REGISTRY_KEY` overrides the registry base key (default:
  the documented `SOFTWARE\Policies\Suveren\Gateway`). Used only by
  `gateway-policy-windows-registry.test.ts`, which points it at a unique
  per-test key so its real `reg add`/`reg delete` calls can never collide
  with the real documented key, or with themselves across parallel runs.

Neither variable is part of the policy contract above — the production
defaults (HKLM then HKCU at the documented path) are covered by their own
test asserting exactly that.

## Testing

- `apps/control-plane/src/__tests__/policy-it-wins.test.ts` and
  `apps/mcp-server/test/policy-it-wins.test.ts` — IT's policy wins over all
  three test switches, in all three copies of the reader (IT's place is moved
  with the in-process hook `_setSystemPolicyLocationsForTests`, not an env var).
- `.github/workflows/bundle-smoke.yml`, step "IT policy cannot be switched off
  with environment variables" — a real policy at the real system place (the
  file on every OS, HKLM on Windows), the shipped CLI and the running gateway
  with all three switches set; on Windows also a moved `ProgramData` and
  `SystemDrive`, a fake `reg.exe` in the start folder and on PATH, and
  registry tools disabled (`DisableRegistryTools`) while an HKLM policy is set.
- `apps/control-plane/src/__tests__/policy-registry-not-found.test.ts` — the
  "not found" decision, the PowerShell fallback and its refusals, and the
  Windows folder taken from the kernel, with Windows' answers simulated.

- `apps/control-plane/src/__tests__/gateway-policy.test.ts` — precedence,
  per-key locking, invalid-value refusal, registry-output parsing (against
  captured fixture text), and that `registryKeyPath()` defaults to the
  documented path when no test override is set.
- `apps/control-plane/src/__tests__/gateway-policy-windows-registry.test.ts`
  — the real `reg add` / `reg query` / `reg delete` path and the real
  PowerShell reader, against a unique per-test registry key; skipped on non-Windows, runs on
  `.github/workflows/bundle-smoke.yml`'s `unit` job (windows-latest leg).
- `apps/control-plane/src/__tests__/gateway-cli-managed-settings.test.ts` —
  spawns the real CLI to prove the refusals end to end, incl. `config
  set/get proxy` and `start --proxy`.
- `apps/*/src/lib/__tests__/as-config.test.ts` /
  `simulation-mode.test.ts` — policy-locked precedence for each resolver.
- `apps/control-plane/src/__tests__/managed-team.test.ts` — the
  `GET /api/groups/me` read and the periodic-check scheduler.
- `apps/control-plane/src/routes/__tests__/auth-managed-team.test.ts` — the
  sign-in refusal end to end (match / wrong team / Personal / AS
  unreachable), against a real Express router with the Authority Server
  call stubbed.
- `apps/control-plane/src/__tests__/session-lock.test.ts` —
  `createManagedWrongTeamLock`'s single-flight lock + emitted message.
- `Proxy`/`NoProxy` end to end: a built bundle, started with
  `SUVEREN_POLICY_FILE` pointing at `{"Proxy": "http://127.0.0.1:<port>"}`
  and a real local CONNECT proxy listening there, shows a real Authority
  Server call (`POST /auth/login`'s pubkey fetch) tunnelled through it —
  verified manually against `bundle/dist` (the packaged artefact, not
  source) with a never-resolves-via-DNS Authority Server hostname, plus a
  control run with no policy file showing the same call fails directly
  instead. Not (yet) an automated CI step — see
  `apps/control-plane/src/__tests__/corporate-proxy.e2e.test.ts` for the
  automated equivalent one level down (real proxy, real TLS, without the
  policy layer or the packaged bundle).
