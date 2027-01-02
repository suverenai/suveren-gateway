# Security Model

## Enforcement Layers

Every gated call that changes something passes through these layers before it runs. A read-only call is checked locally, against the mandate and its read limits, and carries no ticket:

```
Tool call arrives
  |
  v
1. Mandate verification (local)
   - Ed25519 signature valid against Authority Server public key?
   - TTL not expired?
   - All required domains covered by a mandate?
   - bounds_hash matches computed hash of stored bounds?
   - scope_hash matches computed hash of stored scope?
  |
  v
2. Bounds checking (local)
   - Numeric constraints: amount <= amount_max
   - Enum constraints: currency, action_type match scope values
  |
  v
3. Authority Server ticket (remote, pre-flight)
   - Per-transaction: amount <= bounds.amount_max
   - Daily cumulative: total <= bounds.amount_daily_max
   - Monthly cumulative: total <= bounds.amount_monthly_max
   - Transaction count: count <= bounds.transaction_count_daily_max
   - Group limits (optional): bounds <= org policy
   - Revocation check: mandate not revoked
  |
  v
4. Tool execution (downstream MCP server)
```

If any layer rejects, the tool call is blocked. The gateway is **fail-closed**: if the Authority Server is unreachable, calls that change something are blocked, because they get no ticket. Read-only calls run on the mandate as the gateway last checked it. It checks every mandate again every 5 minutes and stops using one 15 minutes after its last successful check. So reads stop within 15 minutes of the Authority Server becoming unreachable, and within about 5 minutes of a revocation.

## What Is Verified

| Check | Where | What it prevents |
|-------|-------|-----------------|
| Ed25519 signature | Gatekeeper (local) | Forged or tampered mandates |
| TTL expiry | Gatekeeper (local) | Use of expired authorizations |
| Domain coverage | Gatekeeper (local) | Execution without required domain owner approval |
| Bounds hash | Gatekeeper (local) | Modification of bounds after the mandate was granted |
| Scope hash | Gatekeeper (local) | Modification of scope after the mandate was granted |
| Per-tx limits | Authority Server (ticket) | Individual transactions exceeding authorized ceiling |
| Cumulative limits | Authority Server (ticket) | Total spend exceeding daily/monthly bounds |
| Revocation | Authority Server (ticket); the Gatekeeper's recheck every 5 minutes for reads | Continued use of revoked authorization |
| Group limits | Authority Server (ticket, optional) | Authorization bounds exceeding org policy |

## Privacy Model

### What the Authority Server sees

The Authority Server receives and stores:
- **Bounds** — numeric limits and structural identifiers (`amount_max: 100`, `profile`, `path`)
- **Bounds hash** — SHA-256 of canonical bounds
- **Scope hash** — SHA-256 of canonical scope (hash only, never content)
- **Gate content hashes** — SHA-256 of the intent text (hashes only)
- **Mandate** — signed blob with all hashes
- **Tickets** — one per action, signed before it runs: amount, action, running totals

### What the Authority Server never sees

- **Scope content** — `currency: USD`, `action_type: charge`, `target_env: staging.acme.internal`
- **Gate content plaintext** — the intent text the person wrote
- **Tool call arguments** — what arguments were passed, beyond the values a bound reads. It does see the tool's name, the action type and those values.
- **Agent conversation** — what the agent discussed with the human before the call

### What stays local (MCP server)

Stored on disk at `~/.suveren/` (or `$SUVEREN_DATA_DIR`), encrypted with vault key when available:

- Gate content plaintext (the intent text)
- Scope content (currency, action_type, target_env, etc.)
- Execution log (tool call history for cumulative tracking)
- Service credentials (Mollie access token, etc.)

How the vault key is protected depends on how the person opens the gateway (see *Authentication* below):

- **Gateways with device keys** (`SUVEREN_DEVICE_KEYS=on`): the vault key is not derived from anything the person types. It is wrapped (AES-256-GCM) by a key that scrypt derives from the person's unlock password. A second wrap of the same key can sit behind Touch ID on macOS, or Windows Hello on Windows, if the person turned it on (the native unlock helper, `packages/unlock-helper`).
- **The check key on a computer without Touch ID** (Windows, Linux, a Mac without the sensor): giving a mandate, approving, adding a device and the other signed steps need this computer's check key. Where there is no Touch ID it is a software P-256 key whose private half is sealed in the vault. The gateway signs with it only inside a page request that carries the unlock password, checked against the vault with scrypt under an attempt limit of its own (`apps/control-plane/src/lib/password-check.ts`). On Windows with unlock by Windows Hello turned on, a fresh Windows Hello prompt may stand in for typing the password (`apps/control-plane/src/lib/platform-checks.ts`). This protects against an AI that works through tools (MCP): it never has the password. It does not protect against an AI or program that controls the computer (screen, keyboard, terminal); that is the responsibility of the customer's IT. On a Mac with Touch ID the check key stays in the Secure Enclave.
- **Gateways without device keys** (older installations, the Docker image, and a gateway that listens beyond this computer): the vault key is derived from the person's Authority Server API key via PBKDF2 (100,000 iterations, SHA-256).

When the gateway locks, the page's part drops the vault key at once. The part that serves the AI keeps its copy of the key and of the connector logins until the gateway stops. Dropping the key does not overwrite its memory. The connectors keep the logins they were started with; locking stops new decisions, it does not wipe those processes' memory. A program running as the person can read that memory.

**A password change is not a new key.** Changing the unlock password does not change the key the data is locked with. Someone who copied the data folder and knew the old password can still open that copy. With that key they can also open what is sealed later. Switching unlock by Touch ID off makes a new key.

**Wrong passwords.** After five wrong unlock passwords in a row the gateway waits before it checks the next one, doubling up to 15 minutes. A program on this computer that sends wrong unlock passwords can keep unlocking, changing the password and switching Touch ID blocked for as long as it keeps sending them. Approving in an open session has its own count and is not blocked by it. In full, blocked: unlock by password, password changes, confirming a change of a connector login with the password (on Windows and Linux without Windows Hello the only way), switching unlock by Touch ID or Windows Hello on or off, and starting over. Not blocked: unlock by Touch ID or Windows Hello, and giving or approving in a session that is already open.

## Encryption at Rest

| File | Contents | Encryption |
|------|----------|------------|
| `gates.json` / `gates.enc.json` | Gate content + scope | AES-256-GCM (with vault key) |
| `execution-log.json` / `.enc.json` | Execution history | AES-256-GCM (with vault key) |
| `vault.enc.json` | Service credentials (API keys) | AES-256-GCM (vault key: wrapped under the unlock password, or PBKDF2 from the API key on gateways without device keys) |
| `integrations.json` | Integration configs (no secrets) | Plaintext |
| `context.md` | Organization context (human-maintained) | Plaintext |

When a vault key is set, plaintext files are migrated to encrypted versions and the plaintext is deleted.

**Who can read the data folder.** On macOS and Linux the data folder is the person's alone (mode 700), made so at every start (on a file system that keeps no modes, such as FAT or SMB, the gateway cannot change that: the log says so and the gateway starts): a folder that was open to others (as `suveren-gateway start` made it up to 0.58, 755 or 775) is closed and the log says so; a folder another user owns, or one every user can write to, is refused and the gateway does not start. The connectors' own databases (records, CRM, ERP) are plain SQLite inside it. The check reads the mode bits only: an access list (ACL) that grants another user more, an administrator, and backups are outside it. On Windows nothing is checked: in the default place the folder takes the access rights of the person's profile, in a place set with `config set data-dir` that place's rights. In the Docker image the volume's rights are the host's.

**What a connector can reach.** Connectors run as you, so they can read and change the gateway's data folder: copy the encrypted vault to guess the password elsewhere, or change `execution-journal.json`. One user account cannot keep its own programs out of its own files; only a separate user or sandbox per connector would, and the gateway does not have that. What the gateway does stop: a connector setting that names the data folder. Every connector, shipped or a company's own, receives the data folder's path. A long unlock password makes guessing the copied vault's password harder. A connector cannot forge a ticket, and the Authority Server's record of every ticket is out of its reach; a program that reads the unlocked gateway's memory could ask for tickets the person's mandates allow. The setting that is stopped is one the person types (a shared folder, a file path) that names the data folder, a folder inside it, or a folder that contains it (the home folder, for example); that connector does not start. An existing file inside the data folder (an ERP company file kept there) is allowed. In the Docker image only the data folder is mounted, so a Files shared folder needs a volume of its own.

## Internal Endpoint Protection

The MCP server exposes `/internal/*` endpoints for the control-plane:

- **Loopback only** — restricted to `127.0.0.1`, `::1`, `::ffff:127.0.0.1`, and the `Host` header must name this machine (a web page that points its own name at 127.0.0.1 is refused).
- **Shared secret, never sent** — the installed gateway makes a random one at every start and hands it to the control plane and the MCP server over a pipe (file descriptor 3). Every call between the two is signed with it and its content encrypted; every answer is signed; before the session or a vault key is handed over, the other part must answer a fresh challenge. While both halves listen on this computer only, a program that takes either port learns nothing it can use. The secret is in no environment of the two halves and on no command line, and connectors never receive it. An operator who starts the two halves by hand (a test stack) may set `SUVEREN_INTERNAL_SECRET` and send it as `X-Internal-Secret`. If `SUVEREN_INTERNAL_SECRET` is set in the environment the installed gateway starts in, the gateway uses that value, and any program that knows it can call `/internal` (see [managed-settings.md](managed-settings.md)).
- **A mandate is only created from an approved request.** `/internal/mandate` accepts a create or change only with the approved proposal and the ticket the Authority Server signed for it; the control plane checks the ticket's signature against the pinned Authority Server key, reads the proposal at the Authority Server, compares its content fingerprint with the arguments, and accepts each ticket once.
- **A connector starts only from its shipped manifest** (unless `SUVEREN_ALLOW_CUSTOM_CONNECTORS=1` is set on a computer without IT policy, for development and tests; a company's own connectors come from IT's folder, below). `/internal/add-integration` builds the entry (command, arguments, environment, credential mapping) from the manifest; the request contributes only its id and the person's own choices. At every start `integrations.json` is compared with the manifests: an entry no manifest vouches for does not start, and an entry that differs is put back to the manifest.
- **Where IT has set a policy, the environment cannot change where connectors and profiles come from.** `SUVEREN_MANIFESTS_DIR`, `SUVEREN_PROFILES_DIR`, `SUVEREN_BUILTIN_GUIDES_DIR`, `SUVEREN_GUIDES_DIR`, `SUVEREN_CONNECTOR_LOCK_DIR`, `SUVEREN_ALLOW_CUSTOM_CONNECTORS`, `HAP_UI_DIST`, `SUVEREN_MCP_INTERNAL_URL` and `SUVEREN_CP_INTERNAL_URL` are ignored and are not passed to the gateway's own processes. Without a policy they stay available for development, tests and Docker.
- **A company's own connectors come only from IT's folder.** The IT policy key `ConnectorsDir` names a folder; it exists nowhere else (no environment variable, option or saved setting). The gateway refuses the folder, or a connector in it, that is not owned by the system or that its own user can change (ownership and real write attempts, at every start and again right before each connector starts), and a connector whose manifest names an npm package, a start command outside its own folder, a profile the gateway does not ship, a sign-in of its own, a report declaration, an environment that changes how a program loads, an empty tool entry, or a tool marked as a read whose name does not start with a reading word and gives no reason. Only the system's own policy places can set the key, not the test switches. A company program runs as the person, like the shipped connectors, and can read the gateway's data folder. A company connector's writes take the same path as ours: limits checked locally, a ticket from the Authority Server before the call. What this does not guarantee: that the manifest is right (a change marked as a read with a harmless name runs without a ticket), that the program is honest or unchanged, anything on a computer without IT policy, or anything against someone who can change the gateway's own files. See [managed-settings.md](managed-settings.md).
- In Docker, both services run in the same container — loopback is sufficient

## Agent Port

Whoever connects to the MCP port (`/sse`, `/messages`, `/mcp`) acts as the signed-in person's agent, under their mandates. So:

- **This machine only, by default.** Both the MCP server and the control plane listen on `127.0.0.1`, and hold the IPv6 loopback address `[::1]` on the same port: the page's address says `localhost`, which browsers try on `[::1]` first, so while the gateway runs no other program (also not another OS user's) can answer there. If another program already holds `[::1]` on that port, the gateway does not start (started by the login service, it then only says so in its log). Not covered: while the gateway is stopped, any program may take its port. With Docker, open the page at `http://127.0.0.1:7400`, because the image does not hold `[::1]` on the host. Set `SUVEREN_BIND_HOST` to listen elsewhere.
- **A token for anything wider.** With `SUVEREN_MCP_TOKEN` set, opening a session requires `Authorization: Bearer <token>` (or `?token=<token>` for clients that cannot send headers). The gateway refuses to start with a non-local `SUVEREN_BIND_HOST` and no token.
- **Docker.** The image listens on `0.0.0.0` inside the container; `docker-compose.yml` publishes the ports on the host's `127.0.0.1` only. The container does not start without `SUVEREN_MCP_TOKEN`, because other containers on the same Docker network can reach its port.
- **Host check.** Without a token, a session is only opened when the `Host` header names this machine or an IP address. That stops DNS rebinding — a web page whose domain points at `127.0.0.1`.
- No CORS headers: no web page can read the MCP server's responses.

## UI and API Port

The control plane (UI, `/auth`, `/api`, `/mcp`, `/internal`, `/events`) checks every request before any route sees it:

- **Host check.** The `Host` header must name this machine (`localhost`, `*.localhost`) or be an IP address; otherwise the answer is `403 Forbidden host`. That stops DNS rebinding on every route, not only on `/events`. A gateway reached under a real name — a reverse proxy, a Docker service name, `mybox.local` — needs that name in `SUVEREN_ALLOWED_HOSTS` (comma-separated hostnames, no port), for example `SUVEREN_ALLOWED_HOSTS=gateway.example.internal`. The host of `SUVEREN_CP_INTERNAL_URL` is allowed automatically.
- **One path, read one way.** A path that contains a backslash (`\` or `%5C`), or that a URL parser would rewrite (`//api/x`, `..` segments), is refused with `400`. Without that, Express and the `/api` proxy read `/api\as\pubkey` differently: the API-key check skipped it while the proxy forwarded it to the Authority Server with the signed-in session.
- **`/api` forwards only what the page uses.** The gateway forwards to the Authority Server only the routes its own page calls, about thirty. Every other route answers `404 not_proxied` at the gateway, so a program that gets a page session reaches only the routes the page itself uses; it cannot request a ticket or change a device. A route on the list is forwarded only after the sign-in check passed: the page session, or the API key on gateways without device keys.
- **OAuth sign-in carries `state`.** `/auth/oauth/<id>/start` issues a random value, valid once, for ten minutes, for that connector only; the callback refuses any other. A page cannot hand the browser a code for someone else's account.
- **No free-form connector start.** `POST /mcp/integrations` is refused (`405`); a connector starts only through `POST /mcp/integrations/<id>/activate`, from its manifest.

## Connector Credentials

Your AI never sees a credential. Each connector receives only the credential for its own system, and holds it while it runs. A compromised connector could misuse its own system's credential, and, because every connector runs as you, it may reach others too (see What remains). That is why connectors are pinned to exact versions and should come from sources you trust.

A harmful connector is not fully contained. Each connector runs as you, so another program running as you can still get at a running connector on some systems. Since 0.59.0 the easy routes are closed: credentials are not in the environment a shipped connector starts with; custom and company connectors still get them there. A shipped connector whose files were changed does not start; on an npm install, a program running as you can also change the list it is checked against. Full separation is planned for a later release.

Connectors install from a lockfile that ships with the gateway (`content/connector-locks/`): exact versions and integrity hashes for the connector and everything below it, installed with `npm ci --ignore-scripts`, so no package runs an install script. A credential is never put on a connector's command line; a connector that needs one in an argument expands a `${VAR}` placeholder from its own environment (the real `mcp-remote` does this; a test starts it against a local stub and reads the header it sends).

Before each start, the gateway compares every file of a shipped connector, and of what it loads, with the list that ships with the gateway. A changed, added or missing file stops that connector, and the gateway says which file. Only a missing type, map or Markdown file (`.d.ts`, `.map`, `.md`; not a licence file) is allowed: the Windows installer removes them, and they add no code. The list sits in the gateway's own folder: on an npm install, a program running as you can change it along with the gateway itself. The Docker image does not have that gap.

**What remains.** A shipped connector gets its credentials over a pipe when it starts, not in its starting environment, so `ps` and `/proc/<pid>/environ` do not show them. On Linux the pipe itself is readable for the moment before the connector reads it. On macOS and Linux with Node 22.14 or newer, its debugger cannot be opened from outside. A custom or company connector still gets them in its environment. Each connector gets only the credentials its own entry maps (never another connector's, never the gateway's own secrets). Any program running as you may still read a running connector's memory where the system allows it (for example Linux without ptrace restrictions), and the values pass to helpers a connector starts. An AI with a terminal under the same user account can therefore still reach connector secrets. On Windows, a value a program sets for itself is visible to tools that read its environment (Process Explorer), so the pipe helps less there. The files are checked just before the start; a program running as you that changes a file in that moment, or a file the connector loads later, is not caught.

A connector starts with a minimal environment: what the operating system needs to run a program, the proxy and company-certificate settings, variables its manifest names in `mcp.passEnv`, and its own credentials. It does not receive the gateway's own secrets or anything else from the environment the gateway was started in.

## Authentication

The gateway does not authenticate agents directly (beyond the agent port rules above). There are two ways in for the person.

**Gateways with device keys** (`SUVEREN_DEVICE_KEYS=on`):

1. **Connect**, once per computer: the page opens the Authority Server in the person's browser, which links this computer's gateway to the person's Suveren account. The person then sets an unlock password and writes down a master code; this computer gets its own device key.
   Before Connect, only someone holding the start code can begin: the code is shown on the terminal that started the gateway, and `suveren-gateway open` (or the start notification) puts a single-use opener for it in the address it hands to the browser. Wrong codes slow further tries down; they never replace the code, and openers keep working. On Linux, for a moment, the one-time opener for the page is on another program's command line (the browser opener, and possibly the browser's own), where other users of this computer can see it. Closing this needs a new hand-over, planned for a later release. Whoever uses it first gets the start. If they also finish Connect, the person's next `suveren-gateway open` lands on the password step under the other account's name: the person must check that name and not continue.
2. **Unlock**, after every restart: the person unlocks the gateway with the unlock password, or with Touch ID on macOS or Windows Hello on Windows if they turned it on. The control plane unwraps the vault key.
3. The control plane signs in to the Authority Server with this computer's device key and gets a session token. The token is pushed to the MCP server via `/internal/configure`; the MCP server uses it for Authority Server calls (mandate sync, tickets). When the token ends, the control plane signs in again by the device key; the vault stays unlocked.
4. **Master code**, the fallback: if the computer or the unlock password is lost, the master code connects a new computer to the same account and removes the devices the person had before. It is never stored on the computer.

**Gateways without device keys** (older installations, the Docker image, and a gateway that listens beyond this computer):

1. Human enters the Authority Server API key in the control-plane UI
2. Control-plane validates the key against the Authority Server, gets a session cookie
3. Control-plane derives the vault key from the API key (PBKDF2)
4. Session cookie + vault key pushed to MCP server via `/internal/configure`
5. MCP server uses the session cookie for Authority Server calls (mandate sync, tickets)

On these gateways the page keeps the API key in memory while it is open and sends it with every request (`X-API-Key`; the live event stream takes it in its address as `?key=`).

## Approving on the gateway page

On a gateway with device keys, approving on the gateway page needs a confirmation on the computer: Touch ID, Windows Hello or the unlock password. The confirmation is tied to that one request and its content, but the Touch ID window shows only the kind of action and the area (below). A gateway without device keys asks for no such confirmation.

Approving needs a touch or the unlock password on this computer, but that check happens on the gateway. A program running as you that has the unlock password, or the running gateway's memory, can sign an approval the Authority Server accepts without a touch. The Authority Server cannot tell. Later: the Authority Server will require the check's proof.

On a Mac, the Touch ID window names the kind of action and the area, not the details. A swap to another area shows there if the person reads it. A swap within the same kind and area does not show: an AI that controls the person's browser can put its own email in place of the person's while the person touches.

Windows Hello names nothing about the request, so there no swap shows.

The unlock password is typed into the gateway page. An AI that controls the browser can read it there, and then approve without the person.

We accept this limit. Where people approve with the unlock password, have them approve on the phone instead.

Approving on the phone closes these gaps: an AI on the computer cannot change what the phone shows or use the phone's key.

The phone app's checks run in code loaded from its web address (app.suveren.ai, or your company's own server). Whoever controls that address could ship code that approves, gives a mandate or adds a device with one Face ID touch, without showing you what it signs. The gateway still runs exactly the action it prepared; the phone cannot change that action's content. A signed app that does not depend on its host comes later.

## Approval by a colleague

- Which team a new mandate belongs to is the Authority Server's word when the owner gives it. The owner sees and signs the approvers' names.
- A team's member list can have at most 8192 versions and 16 admins. Past that, team approvals stop for good and a new team is needed.
- A colleague who leaves on their own and later removes the phone that signed the leave is listed again on gateways until the admin signs the removal. Their approvals do not count meanwhile: the Authority Server refuses them.

## What a connector sends to the AI

The gateway cannot stop instructions hidden in what a connector sends to the AI. It limits what they can cause: every action still needs a mandate and a ticket, and an approval where the mandate asks for one. Within the mandate, a hidden instruction can still steer the AI.

The gateway also reduces what hidden text can do:

- it removes some invisible characters (hidden tag characters, text-direction overrides, terminal control codes; in descriptions also zero-width characters);
- it cuts long text (a description at 8,192 characters, an answer at 256 KB unless the connector's manifest declares a larger limit for that tool);
- it escapes some text that imitates the gateway's own notes;
- it does not offer a tool whose name or schema is over the limits (see "Connect your own system").

It does not look into file contents or encoded text.

## The AI mark

The gateway refuses a line that reads like its AI mark, also with look-alike letters, invisible or blank characters, other line breaks, reordering controls and HTML. It does not know every look-alike letter in Unicode, and a different wording ("Message sent by an AI agent") is not refused. The real mark is always added at the end of the text of a message a connector's manifest declares as one.

## Fail-Closed Design

The system is designed to fail closed — if any component is unavailable, execution stops:

| Failure | Result |
|---------|--------|
| Authority Server unreachable | Calls that change something blocked (no ticket); reads stop 15 minutes after the last successful check |
| Authority Server refuses to issue the ticket | Tool call blocked |
| Mandate expired | Connector tools stay listed (except the simulation set-up tools); calls are refused |
| Mandate revoked | Calls that change something blocked (the Authority Server refuses the ticket); reads stop at the next check, within about 5 minutes |
| Wrong vault key | Gate content unreadable, stored gates empty |
| No mandate | Connector tools stay listed (except the simulation set-up tools); calls are refused |

On Windows, install settings live in the registry and carry no format number, so they are not checked. On macOS and Linux, a gateway that refuses to start because of a newer data file is restarted again and again by autostart; the page does not load, and the reason is in `gateway.log`.

There is no degraded mode. Execution without proof is execution without accountability.
