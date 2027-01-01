# Connect your own system

This guide is for the person who connects a company's own system to Suveren, and for the IT person who installs it.
It describes the first version of company connectors. It needs an IT policy on the computer (see
[managed-settings.md](managed-settings.md)); on a computer without one, company connectors do not load.

## What this gives you

Your AI can read from and write to your own system, under the same rules as every connector Suveren ships. The person
gives a **mandate** with **limits** and a **scope**. Before a change, the **Authority Server** signs a **ticket**.
Without a ticket nothing is changed. You do not change Suveren and you do not wait for a new Suveren version: you put a
small program and a description of it (the **manifest**) into one folder that only IT can change. A gateway update does
not remove it.

A connector is two files in one folder:

- the **program**: a small MCP server that talks to your system. It does the actual work.
- the **manifest** (`manifest.json`): tells Suveren what the program's tools are, which of them only read, which change
  something, and which **profile** they belong to. The profile holds the limits the person can set.

## What Suveren checks, and what it does not

Suveren checks that:

- the folder, every folder above it and every file in it belong to the system (root on macOS and Linux; Administrators,
  SYSTEM or TrustedInstaller on Windows), and the person using the computer cannot change any of it. This is checked
  when the gateway starts and again right before each connector starts, and the connector is also refused if its
  `manifest.json` changed since the gateway started;
- the manifest's format version (`manifestVersion`, "1" when it is absent) is one this gateway reads;
- the manifest is complete and every tool is described (a tool the manifest does not describe is refused);
- the connector uses a profile Suveren ships, named by its full id;
- the program is a file inside the connector's own folder, or `node` with a script inside it;
- nothing is downloaded: there is no npm package;
- every tool has a description of its own (an empty one would run as a read, so it is refused), and a tool marked as a
  read has a name that starts with a reading word (`get`, `list`, `find`, `search`, `read`, `show`, `count`, `check`,
  `export`) and has no word in it that says a change (`delete`, `send`, `pay`, `replace`, ...) or joins two steps (`and`, `or`,
  `then`, `to`), unless the manifest
  states why.
- the program is the one IT recorded: IT puts a fingerprint of each connector folder into its policy (`ConnectorFingerprints`),
  and the gateway refuses a connector whose files differ or for which none is recorded (see
  [connector-fingerprints.md](connector-fingerprints.md));
- the connector brings no sign-in of its own, no report declaration, and no environment variable that changes how a
  program loads (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_...`, `PATH`, ...).

Suveren does **not** check that:

- the manifest is right. If a tool changes something but the manifest marks it as a read, with a name that does not
  sound like a change (`sync_orders`, say), it runs **without a ticket and without limits**. This is the one mistake
  Suveren cannot catch. Whoever approves the manifest has to read the list of tools marked as reads.
- the program is honest. The program can do anything in its own system. It can also give
  false answers, including the data shown on an approval card.
- a scope value the AI passes is true. It is the AI's claim. Suveren checks the claim against the mandate, not against your
  system: an AI allowed only `lead` that passes `lead` for a record that is really a `customer` passes the check, and the
  approval card shows `lead`. The connector has to read the real value from its own system and refuse when it differs (see
  step 2).
- anything holds on a computer without IT policy, or against someone who can change the gateway's own files.

## Step by step

### 1. Choose the profile

A profile says what the person can limit. Look at the profiles Suveren ships
(<https://github.com/humanagencyprotocol/hap-profiles>) and take the one that fits your system. For a customer register
that is `customers`. Open its newest file (for example `customers/0.12.profile.json`) and read:

- `boundsSchema.actionTypes`: the kinds of change the profile knows (`write`, `delete`, `setup`). Each change tool of
  your connector must say which one it is.
- `boundsSchema.fields`: the limits. `read_access` allows reads. `write_daily_max` is the most writes per day.
  The Authority Server counts them across all of the person's AIs.
- the scope (`scopeSchema`): values that narrow where the mandate applies, for example `contact_type`. A change tool
  must pass the value the person's scope is checked against. You map one of the tool's arguments to it.

Use the profile's **full id**, written as in the catalog's `index.json`, for example
`github.com/humanagencyprotocol/hap-profiles/customers@0.12`. The short name `customers` is refused: the check tells you
the full id to use. Use the version your team switched on under **Profiles** on the Authority Server's Team page. A new kind of authority (your own profile) is not possible in this version.

### 2. Write the program

The program is an MCP server that speaks over standard input and output. This one has no dependencies and handles five
tools. Replace the in-memory list with calls to your own system.

**Rule: a scope value the AI passes is a claim.** Suveren checks it against the person's mandate, nothing more. A tool that
changes or deletes a record must read the record's real value (here: its type) from your own system and refuse when it does
not match the value the AI passed. Without that check, an AI allowed only `lead` can change a `customer` by saying `lead`,
and the approval card shows the false `lead`. `update_contact` and `delete_contact` below do this check. (You can also use the official MCP SDK; a program with
its own `node_modules` folder inside the connector's folder works too.)

`acme-customers/server.mjs`:

```js
// Acme's customer register as a connector: a small MCP server over stdio, with no dependencies.
// It speaks the MCP protocol directly: one JSON message per line on stdin, one per line on stdout.
// Replace the in-memory `contacts` with a call to your own system.
import { createInterface } from 'node:readline';

const contacts = new Map([['c1', { id: 'c1', name: 'Ada Example', type: 'customer' }]]);
let next = 2;

const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const refuse = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });
// The AI passes `contact_type` as a claim. Check it against the record's real type before acting.
const realTypeMatches = (contact, claimed) => contact.type === claimed;
const tools = {
  find_contacts: { description: 'Find contacts by name', properties: { query: { type: 'string' } },
    run: ({ query = '' }) => text([...contacts.values()].filter((c) => c.name.toLowerCase().includes(String(query).toLowerCase()))) },
  get_contact: { description: 'Get one contact', properties: { id: { type: 'string' } }, required: ['id'],
    run: ({ id }) => text(contacts.get(id) ?? null) },
  create_contact: { description: 'Create a contact', properties: { name: { type: 'string' }, type: { type: 'string' } }, required: ['name', 'type'],
    run: ({ name, type }) => { const c = { id: `c${next++}`, name, type }; contacts.set(c.id, c); return text(c); } },
  update_contact: { description: 'Change a contact', properties: { id: { type: 'string' }, name: { type: 'string' }, contact_type: { type: 'string' } }, required: ['id', 'contact_type'],
    run: ({ id, name, contact_type }) => {
      const c = contacts.get(id); if (!c) return text(null);
      if (!realTypeMatches(c, contact_type)) return refuse(`Contact ${id} is a ${c.type}, not a ${contact_type}. Nothing was changed.`);
      if (name) c.name = name; return text(c); } },
  delete_contact: { description: 'Delete a contact', properties: { id: { type: 'string' }, contact_type: { type: 'string' } }, required: ['id', 'contact_type'],
    run: ({ id, contact_type }) => {
      const c = contacts.get(id); if (!c) return text({ deleted: false });
      if (!realTypeMatches(c, contact_type)) return refuse(`Contact ${id} is a ${c.type}, not a ${contact_type}. Nothing was deleted.`);
      return text({ deleted: contacts.delete(id) }); } },
};

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined) return; // a notification: nothing to answer
  const { id, method, params = {} } = request;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'acme-customers', version: '1.0.0' } } });
  } else if (method === 'tools/list') {
    send({ id, result: { tools: Object.entries(tools).map(([name, t]) => ({
      name, description: t.description, inputSchema: { type: 'object', properties: t.properties, required: t.required ?? [] } })) } });
  } else if (method === 'tools/call') {
    const tool = tools[params.name];
    send(tool ? { id, result: tool.run(params.arguments ?? {}) } : { id, error: { code: -32602, message: `Unknown tool ${params.name}` } });
  } else if (method === 'ping') {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
```

### 3. Write the manifest

The manifest is Suveren's own format: the tools are described under `toolGating.overrides`. (It is not the `tools` map of
the protocol text. That map and a JSON schema for the manifest are still to come, and this guide changes with them.)

A manifest may start with `manifestVersion`, the version of this format. Its value is the text `"1"`. Without the field,
the gateway reads the manifest as version "1". A gateway reads the current version and the one before it. It refuses any
other value and says which versions it reads.

`acme-customers/manifest.json`:

```json
{
  "manifestVersion": "1",
  "id": "acme-customers",
  "name": "Acme customers",
  "version": "1.0.0",
  "description": "Acme's own customer register",
  "icon": "users",
  "profile": "github.com/humanagencyprotocol/hap-profiles/customers@0.12",
  "mcp": {
    "command": "node",
    "args": [
      "server.mjs"
    ]
  },
  "credentials": {
    "fields": [],
    "envMapping": {}
  },
  "oauth": null,
  "localOnly": true,
  "toolGating": {
    "default": {
      "executionMapping": {},
      "staticExecution": {}
    },
    "overrides": {
      "find_contacts": {
        "category": "read",
        "boundField": "read_access",
        "requiredValue": "unlimited"
      },
      "get_contact": {
        "category": "read",
        "boundField": "read_access",
        "requiredValue": "unlimited"
      },
      "create_contact": {
        "summary": "New contact {name}",
        "executionMapping": {
          "type": "contact_type"
        },
        "staticExecution": {
          "action_type": "write"
        },
        "actionLabel": "Contact created"
      },
      "update_contact": {
        "summary": "Change contact {name,id}",
        "preview": {
          "tool": "get_contact",
          "args": {
            "id": "id"
          },
          "fields": [
            "name",
            "type"
          ]
        },
        "executionMapping": {
          "contact_type": "contact_type"
        },
        "staticExecution": {
          "action_type": "write"
        },
        "actionLabel": "Contact updated"
      },
      "delete_contact": {
        "summary": "Delete contact {id|id}",
        "preview": {
          "tool": "get_contact",
          "args": {
            "id": "id"
          },
          "fields": [
            "name",
            "type"
          ]
        },
        "executionMapping": {
          "contact_type": "contact_type"
        },
        "staticExecution": {
          "action_type": "delete"
        },
        "actionLabel": "Contact deleted"
      }
    }
  }
}
```

What each part does:

- `id`: the connector's id. It must be the name of its folder and must not be the id of a connector Suveren ships.
- `profile`: the profile's full id.
- `mcp`: how to start the program. `"command": "node"` runs the script in `args[0]` with the Node that runs the gateway.
  Or name a program file inside the folder, for example `"command": "./acme-customers"`. Nothing else is allowed: not
  `npx`, not a program found on the computer's search path, not a file outside the folder.
- `credentials`: what the person has to enter (a password, an address). Each field is passed to the program as an
  environment variable, as `envMapping` says. The program gets only these, plus what the operating system needs to run
  a program and the company's proxy and certificate settings. The empty lists here mean this connector needs nothing.
- `localOnly`: `true` for a connector that touches only this computer. Leave it out for a connector that reaches a
  system elsewhere.
- Each entry under `overrides` is a tool of the program:
  - **a tool that only reads**: `"category": "read"`, with `boundField` and `requiredValue`, so the person's
    `read_access` limit applies. A read runs without a ticket.
  - **a tool that changes something**: `staticExecution.action_type` says which action type of the profile it is.
    `executionMapping` maps an argument of the tool to a value the scope checks (`"type": "contact_type"` means: the
    argument `type` is the contact type). `summary` is the sentence the approval card shows; `{name}` takes the
    argument `name` (see "The headline and the AI's words"). `actionLabel` is the words for the finished action.
  - **`preview`**: Without a preview the card shows the AI's values. With one, the gateway reads the real record when the
    card opens on the gateway page and shows it next to them. The phone app does not show it yet. `tool` is a read tool of
    the same connector, `args` maps its argument to the change tool's argument (`"id": "id"`), and `fields` names the
    values the card shows first.

### 4. Check it

```
suveren-gateway check-manifest --manifest-only acme-customers
```

It runs the checks the gateway runs at start and prints what it would refuse. Exit code 0 means it would load, 1 means
something would be refused, 2 means it could not run. Fix what it names and run it again. `--manifest-only` leaves out the
folder checks (who owns the folder and who can change it): your own folder while you write it is never the system's, so it
would always be refused. IT runs the check without that flag (see "For IT").

### 5. Hand it to IT

IT puts the folder where only IT can change it, names it in the policy and records its fingerprint (see below). The gateway loads it at its next
start. The person then switches the connector on at **Connectors** (it says "Added by your company") and gives a mandate
under the profile.

## Read or write: the name check

A tool marked as a read runs without a ticket and without limits other than read access. So Suveren looks at the name.
A tool marked as a read must have a name that starts with one of these words: `get`, `list`, `find`, `search`, `read`,
`show`, `count`, `check`, `export`, and it must not contain a word that says a change anywhere (`get_invoice` and
`getInvoice` do; `deleteinvoice`, `sync_orders`, `run_job` do not start with a reading word, and `get_and_delete`,
`find_and_replace`, `export_and_send` and `check_out_cart` contain a word that says a change). Words are split at `_`,
`-`, `.` and capital letters. A name with a joining word (`and`, `or`, `then`, `to`) needs a reason too (`get_and_exec`, `export_to_ftp`). A name like `list_orders` also needs a reason: `order` is on the list of change words. Any
other name is refused with:

> the tool "sync_orders" is marked as read, but its name does not start with a reading word (get, list, find, search,
> read, show, count, check, export) or says a change ("sync"). A read runs without a ticket and without limits. If it only reads, add
> "readReason" to its entry saying why; if it changes something, remove "category": "read" and describe the change

If the tool really only reads (a `sync_status` that shows the state of the last sync), add a reason:

```json
"sync_status": {
  "category": "read",
  "boundField": "read_access",
  "requiredValue": "unlimited",
  "readReason": "Shows the state of the last sync. It changes nothing."
}
```

A tool with an empty entry (`"delete_invoice": null`) is refused too: the gateway would treat it as a read.

The connector's card on the **Connectors** page lists every tool the manifest marks as a read, with the reason where
there is one. The check only looks at names. It cannot tell that `get_report` changes something. Whoever approves the
manifest reads the list of reads.

## Better approval cards (optional)

Without more, the approval card shows the values the AI passes. A `summary` (as above) turns them into a sentence, and
`display` names and orders the fields. For a tool that changes a record that already exists, add a `preview` (gateway
page only, see above): it is what shows the approver the real values.

### The headline and the AI's words

The AI writes every argument. So the headline shows a value only when it cannot be a sentence. Everything else leaves the
headline and stands on its own line below it, labelled "Written by the AI". You do not have to mark anything: a value
the template says nothing about counts as the AI's words.

Example: `"Payment of {amount|money}: {description|short}"` shows the headline "Payment of 5,000.00 EUR" and below it
"Written by the AI: agreed with the CFO".

| In the template | In the headline when |
|---|---|
| `{x\|money}`, `{x\|percent}` | it is a number |
| `{x\|date}` | it is an existing date such as `2027-01-08` |
| `{x\|list}` | every entry is an e-mail address or a number |
| `{x\|id}` | it is a numbered id (`c-1007`, `INV-2026-0042`) or a UUID. A random id such as `tr_WDqYK6vllg` is shown on the AI's line, because nothing tells it from words without blanks |
| `{x\|ref}` | the gateway read the record's name itself through a `preview` with `attach`; else a short id |
| `{x\|scope}` | `executionMapping` maps `x` straight to a required scope field that has a constraint (the gateway refuses the manifest otherwise), and it is one word |
| `{x}` | it is a number, `true` or `false` |
| `{x\|short}` | never; at most 60 characters are shown on the AI's line |

When the AI's words leave the sentence, the colon, dash or comma before them goes too, unless words
follow. Anywhere else "…" stands in their
place: `"Delete contact {name}"` becomes "Delete contact …". Put a value in `[ ]` to let it go without a trace:
`"New contact[ {name}][ ({company})]"` becomes "New contact". A part in `[ ]` with words of its own keeps them
(`"[ except for {name}]"` becomes "except for …"). A part in `[ ]` also goes when its value is missing.

The phone app shows such a sentence only for the connectors Suveren ships. For yours its headline is the tool's
bare name, drawn as a name (`create_payment`); the values stand below it as always. The phone cannot check who wrote a sentence that arrives with a
request, so it takes none from there.

## Messages from `check-manifest`, and what to do

| Message starts with | What to do |
|---|---|
| `"manifestVersion" is x, which this gateway does not read` | Use a version the message names. |
| `there is no manifest.json in this folder` | Put the manifest in the connector's folder, named `manifest.json`. |
| `manifest.json is not valid JSON` | Fix the JSON; the message says where. |
| `the id "x" must be the name of the connector's folder` | Rename the folder or the id so they are the same. |
| `the id "x" is already used by a connector Suveren ships` | Choose another id. |
| `"npmPackage" is not allowed` | Remove `npmPackage` and `npmVersion`. The program is a file in the folder. |
| `"personalDefault"`, `"replaces"`, `"mcp.passEnv" is not allowed` | Remove it. Use `credentials` for what the program needs. |
| `... names the profile "x". Name it by its full id` | Use the full id the message gives. |
| `... names the profile "x", which this gateway does not ship` | Use a profile Suveren ships. |
| `"mcp.command" is "x". It must be a file inside the connector's folder` | Use `node` with a script, or a program file in the folder. |
| `the script/program "x" lies outside the connector's folder` | Put it inside the connector's folder. |
| `the tool "x" is marked as read, but its name does not start with a reading word` | See "Read or write" above. |
| `the tool "x" has an empty entry` | Describe the tool: `"category": "read"` if it only reads, otherwise what it changes. |
| `"oauth"`, `"report"` `is not allowed` | Remove it. Use `credentials` for what the program needs. |
| `the environment variable "x" is not allowed` | Remove it: it changes how a program is loaded. |
| `the id "x" is already used by a connector or tool group Suveren ships` | Choose another id (`setup` and `report` are Suveren's own too). |
| `... is not owned by the system` / `... can change the folder` | IT: see "For IT" below. |
| any other message | It is one of the checks every shipped connector passes too. The message names the field. |

## For IT

**1. The folder.** Create one folder that standard users cannot change, next to the policy file:

| System | Folder |
|---|---|
| Windows | `C:\Program Files\Suveren\connectors` |
| macOS | `/Library/Application Support/Suveren/connectors` (not `/etc/...`: on macOS `/etc` is a link to `/private/etc`, and a path with a link is refused) |
| Linux | `/etc/suveren/connectors` |

Not `C:\ProgramData`: standard users may create files there, so every folder below it would be refused. The gateway's check
that the person cannot change a folder is a real attempt to create a file in it and in each folder above it, and that is only
reliable where standard users have no right to create files, as in `C:\Program Files`. The policy file stays in
`C:\ProgramData\Suveren`, as before.

Inside it, one folder per connector: `acme-customers/manifest.json` plus the program. The gateway reads these only at
start.

Permissions: the person (the user the gateway runs as) may read and run, never change or add, and everything must be
owned by the system, including every folder above (`/Library/Application Support`, `/etc` and `C:\Program Files` are). On macOS
and Linux: owned by root, `755` for folders and programs, `644` for the rest. The user the gateway runs as must not be
an administrator, because an administrator can write to those folders. On Windows: full control for Administrators and
SYSTEM, read and run for Users, nothing more. For example
`icacls "C:\Program Files\Suveren\connectors" /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Users:(OI)(CI)RX"`.

At every start, and again right before each connector starts, the gateway checks who owns the folder, each folder above
it and every file, tries to create a file in each folder and to open each file for writing, and looks for links that
lead out. If the gateway's own user can, the folder (or that connector) is refused. On macOS and
Linux this is the operating system's real answer. On Windows the attempt is made against the access list in the same
way, but this has not been verified on a managed Windows laptop; run `check-manifest` there once as a standard user
before you roll it out and confirm the folder is refused when you grant Users write access. A gateway that runs as the
superuser (root) can always write, so it always refuses the folder.

**2. The policy key.** Set `ConnectorsDir` to the folder's full path, where you set the other managed settings:

```json
{ "ConnectorsDir": "/etc/suveren/connectors" }
```

in `gateway-policy.json`, or as a string value `ConnectorsDir` in `HKLM\SOFTWARE\Policies\Suveren\Gateway`. There is no
environment variable, option or saved setting for it, by design. See [managed-settings.md](managed-settings.md).

**3. Record the fingerprint.** After the last change to the connector folders, print the value:

```
suveren-gateway check-manifest --fingerprints "/etc/suveren/connectors"
```

Put the line it prints into the policy as `ConnectorFingerprints`, next to `ConnectorsDir`. Record it again after every
change to a connector's files. A connector with no entry, or whose files differ, is refused. Updating from gateway 0.56.0:
record the fingerprints first, then update. Details: [connector-fingerprints.md](connector-fingerprints.md).

On Windows, record with a copy of the gateway that you unpack without installing it. As administrator:

```
msiexec /a suveren-gateway-0.57.0-windows-unsigned.msi /qn TARGETDIR=C:\SuverenIT057
"C:\SuverenIT057\LocalApp\Programs\Suveren\suveren-gateway.cmd" check-manifest --fingerprints "C:\Program Files\Suveren\connectors"
```

Do not install the gateway in your own administrator account for this. On a computer where someone already uses the gateway, that can stop theirs.

**4. Before a rollout and before every gateway update.** Run `suveren-gateway check-manifest <folder>` with the gateway
version you are about to roll out, as the user the gateway runs as: a folder that user can change is refused here exactly as
the gateway refuses it (exit 1, "refused"), and so is a folder the system does not own. If you run it as an administrator
who may change the folder, add `--as-it`: then "the gateway's user can change it" is only printed as a note, and the
result says nothing about that. With `--as-it` you can leave the folder out: the command then checks the `ConnectorsDir` your
policy names, for example `sudo suveren-gateway check-manifest --as-it`. Do not write `.`: that is the current folder. `--as-it` also checks that only administrators can change IT's policy file. If anyone else can, it says so and stops. A newer gateway can add a check that an older manifest fails, or stop reading an old manifest version. The connector is then
refused with a reason on the **Connectors** page. The AI no longer sees its tools. If the AI calls a tool of a connector refused this way, it is told that the company's IT switched it off and has to fix it.

**5. What the person sees.** A loaded connector says "Added by your company". A refused one is listed under "Not loaded"
with the reason. A change of the folder takes effect at the gateway's next start.

**6. What survives.** The folder is outside the gateway's install folder and outside the person's data folder, and the
policy key stays. A gateway update, or a reinstall, does not remove the connector. What a gateway update can do is refuse
it (see 4).

## Limits of this version

- Only on a computer with an IT policy, and only with the key `ConnectorsDir` set in the system's own policy place (the
  registry or the policy file). The test switches for the policy file (`SUVEREN_POLICY_FILE` and the like) do not count for
  this key.
- Only profiles Suveren ships. Your own profile is not possible yet.
- A program from the folder only. No npm package.
- IT is the only party that vouches for the connector. A second confirmation on the Authority Server is not part of this
  version.
- A connector marked as a read that really changes something runs without a ticket.
- What your program sends to the AI is limited:
  - descriptions: cut at 8,192 characters;
  - answers: cut at 256 KB of text. A tool that carries files declares its own limit in the manifest (`maxResultBytes`); an answer over that limit is not shown at all;
  - at most 300 tools; a connector with more is refused;
  - a tool name over 64 characters (counting your connector id; letters, digits, `_`, `-`; no `__` inside the name) or a schema over 64 KB: that tool is not offered;
  - the gateway does not run your schema's regular expressions (`pattern`).
- A company connector's program runs as the person using the computer, the same as the connectors Suveren ships. It can
  read the gateway's data folder. The gateway holds the credential of each system in its own encrypted store and gives a
  program only its own.
- On Windows, who owns the files is read with PowerShell, and the check that the user cannot write has not been verified
  on a managed Windows laptop.
