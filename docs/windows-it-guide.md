# Windows installer — a guide for IT

Suveren Gateway ships for Windows as a `.msi` installer. We build it but we do
**not sign it** — we don't sell the software, so there's no commercial reason
for us to hold a code-signing certificate. Instead, we publish it with a
verifiable origin, and **your IT team checks it, signs it with your own
certificate, and distributes it** through your normal software deployment
(Intune). This page is everything you need to do that.

## 1. Get the release

Every release is published on GitHub:
<https://github.com/suverenai/suveren-gateway/releases>

Use version 0.59.0 or newer. The installers of 0.58.0 and older have a fault: when they run silently, Windows closes
other programs that have a Suveren file open, without asking.

Download three files for the version you want:
- `suveren-gateway-X.Y.Z-windows-unsigned.msi` — the installer (unsigned)
- `suveren-gateway-X.Y.Z-windows-signing-kit.zip` — everything needed to sign it yourself
- `SHA256SUMS` — checksums for both

## 2. Verify where it came from

Two independent checks — do both.

**Checksum** (proves the files weren't corrupted or swapped in transit):

```powershell
Get-FileHash suveren-gateway-X.Y.Z-windows-unsigned.msi -Algorithm SHA256
# compare the Hash value against the matching line in SHA256SUMS
```

**Build provenance** (proves the file was actually built by our GitHub Actions
workflow from the tagged source — not hand-assembled and uploaded by someone
with repo write access):

```powershell
gh attestation verify suveren-gateway-X.Y.Z-windows-unsigned.msi `
  --owner suverenai
```

(Needs the [GitHub CLI](https://cli.github.com/).) Do the same for the
signing-kit zip. Don't proceed to signing until both checks pass.

## 3. Sign it with your own certificate

Unzip the signing kit. It contains:

```
payload/              the installer's contents (Node.js runtime, the gateway,
                       and every connector it uses — ERP, CRM, calendar, etc.)
wix/Product.wxs        the installer's source (WiX Toolset)
launcher.cmd            the small script the Start Menu shortcut runs
build-signed.ps1        the script below
```

Run, with your code-signing certificate's thumbprint:

```powershell
.\build-signed.ps1 -Thumbprint <your-certificate-thumbprint>
```

This signs every `.exe`, `.dll` and `.node` file inside `payload\` (strict
policies such as WDAC or AppLocker check every loaded binary, not just the
installer), rebuilds the `.msi` from the now-signed payload, signs the `.msi`
itself, and writes a fresh `SHA256SUMS` for what it produced. One of the signed
files is the gateway's unlock helper (`gateway\helper\windows-<arch>\suveren-unlock-helper.exe`,
used for Windows Hello). The gateway checks its SHA-256 before every start, so the script
writes the helper's hash lists again for the signed file; without that, Windows
Hello stays off and the unlock password is the only way in. Needs
`signtool.exe` (from the Windows SDK) and the WiX CLI with its UI extension
(`dotnet tool install --global wix --version 5.0.2` then `wix extension add -g
WixToolset.UI.wixext/5.0.2`) on the machine you run it on.

If you'd rather use a `.pfx` file instead of a certificate already in a
store: `.\build-signed.ps1 -PfxPath .\your-cert.pfx`.

On a computer without Touch ID, people approve by typing the unlock password into the gateway page. An AI that controls the browser can read it there and then approve without the person. Have these people approve on the phone.

## 4. Distribute via Intune

The installer is **per-user** — it installs under
`%LOCALAPPDATA%\Programs\Suveren`, needs **no admin rights**, and shows **no
UAC prompt**. In Intune:

1. Package your now-signed `.msi` as a **Win32 app**.
2. Install behavior: **User** (not "System") — a per-user `.msi` run in
   System context would install into the System account's own, inaccessible
   profile, not the signed-in user's.
3. Install command: `msiexec /i suveren-gateway.msi /qn`
4. Uninstall command: `msiexec /x suveren-gateway.msi /qn`

No further configuration is required for the app to install — the gateway
starts itself and sets up autostart the first time the user opens it from the
Start Menu.

### Windows: one person per computer

On a computer where someone already uses the gateway, a second Windows account gets no gateway. Do not install it in IT's own administrator account on someone else's computer: that can stop their gateway.

### Authority Server, port and data folder

`AS_URL` names the Authority Server the gateway uses. There is no default: a
gateway installed without it (and without the `AsUrl` policy key, §5) starts,
but signs nothing in until one is set; its page says how.

The other three install options change where the gateway listens and keeps its
data. Each is optional; leave it out for the default.

| Option | Default | Meaning |
|---|---|---|
| `AS_URL` | (none) | Address of the Authority Server, `https://…` (`http://` only for localhost) |
| `PORT` | `3400` | Port of the gateway app in the browser |
| `MCP_PORT` | `3430` | Port AI assistants connect to (`http://localhost:<MCP_PORT>/mcp`) |
| `DATA_DIR` | `%USERPROFILE%\.suveren` | Folder for the vault, mandates and logs — a full path |

```
msiexec /i suveren-gateway.msi /qn AS_URL=https://as.example.com PORT=3500 MCP_PORT=3530 DATA_DIR="D:\Suveren"
```

Ports must be 1024–65535 and different from each other; an invalid value stops
the install before anything is installed, and so does an `AS_URL` that does not
start with `https://` (or `http://localhost` / `http://127.0.0.1`). A
double-click install shows the same four fields on a "Gateway settings" page.

The values are saved per user in `HKCU\Software\Suveren\Gateway` (`AsUrl`,
`Port`, `McpPort`, `DataDir`) and kept on upgrade — an upgrade command does not
need to repeat them. The user can change them later with `suveren-gateway config
set as-url|port|mcp-port|data-dir` (a saved `as-url` wins over the installer's). **Changing the data folder does not move existing
data.** Uninstalling removes the saved values but never the data folder.

On a computer that already ran an earlier version, the update keeps the server it used. To point it at another server, use the AsUrl policy or run `suveren-gateway config set as-url <address>`. The installer's AS_URL field does not change it.

To lock them so the user cannot change them, use the `AsUrl`, `Port`, `McpPort`
and `DataDir` policy keys instead (§5).

## 5. IT-managed settings

Your policy settings — Authority Server address, a TLS certificate for a
company proxy, TLS pinning, simulation mode, the corporate proxy itself, the
gateway's ports and data folder, and which team a gateway is bound to —
are set centrally via the Windows registry (`HKLM\SOFTWARE\Policies\Suveren\
Gateway`, or `HKCU` for the same key) and read by every installed gateway.
Settings made this way are shown to the user as "set by your IT" and cannot be
changed from the gateway's own UI or CLI. Full reference, including every
registry value name and type:
**[`managed-settings.md`](managed-settings.md)**.

Step by step, with a complete example: [IT settings: a guide](it-settings-guide.md).

**The proxy, specifically:** on a company laptop the proxy is usually already
configured at the Windows/system level, not something a user sets in a shell
— push it via the `Proxy` (and, if needed, `NoProxy`) registry keys rather
than relying on `HTTP_PROXY`/`HTTPS_PROXY` being present in whatever
environment the gateway happens to start in. A policy-set `Proxy` **overrides**
an already-set `HTTP_PROXY`/`HTTPS_PROXY`, so this is safe to push even to
machines that already have one. See the README's
[**"Behind a company proxy"**](../README.md#behind-a-company-proxy) section
for the full behaviour (what gets proxied, TLS inspection, and the one
combination — proxy plus TLS pinning — that refuses on purpose).

**Your own connectors:** put them in a folder only administrators can change and name it with the `ConnectorsDir` registry value. See [connect-your-own-system.md](connect-your-own-system.md) and [managed-settings.md](managed-settings.md).

**Binding a gateway to one team:** push the `Team` registry key (the
team's **id**, not its name — names are not unique across accounts; find it
on your Authority Server's team page) to lock a gateway to that one team.
Sign-in is refused for any account not currently in it, naming the team and
the account; the gateway locks itself (same as a session ending) if the
signed-in account later leaves or is removed. See
[`managed-settings.md`](managed-settings.md#team--binding-a-managed-gateway-to-one-team)
for the exact refusal text and how the check is re-run while signed in.

## 6. Network requirements

The installer is fully **offline** — the Node.js runtime and every connector
it uses are already inside the `.msi`. Installing and running it needs:

- **No access to the public npm registry.** The gateway never runs `npm
  install`; every connector ships pre-installed and pinned to an exact,
  tested version.
- **Access to your Authority Server's address only** — the one your policy
  settings (`AsUrl`, see §5) or the installer's `AS_URL` name; there is no
  default, and a gateway with none set signs nothing in, reached either directly or through a
  corporate proxy set via the `Proxy` policy key (§5) — with
  `InstallMethod = managed` (§7) the gateway contacts nothing else. Without it,
  the gateway also asks `registry.npmjs.org` once an hour for the newest version
  number; up to gateway 0.55.0 it asked even with `managed`. Behind a TLS-inspecting proxy, point the gateway at your root
  certificate via the same policy settings.
- **The person's browser reaches the Authority Server too**, once per computer:
  **Connect** opens the person's browser at your Authority Server's address to
  link this computer's gateway to the person's account on that server.
- **The Suveren app** (optional, on the person's phone) runs at the second
  address you set up with the Authority Server. The phone reaches it directly; it does not go
  through the gateway or this computer.

## 7. Updates

**Set `InstallMethod = managed` in your policy (§5).** Without it, the gateway
assumes the person installed it themselves, checks `registry.npmjs.org` once an
hour and shows a red "Update available — Download installer" banner pointing at
the public release. With it, the gateway checks for no updates and shows no
banner: you bring new versions.

To update:

1. Download the new release, verify it (§2), sign it (§3) — **every version
   needs re-signing**; a signature on 1.2.0 does not carry over to 1.3.0.
2. Push the new `.msi` through Intune the same way. Windows treats it as an
   upgrade: the installer stops the running gateway (also one started by the
   login task), replaces the files, keeps the user's data in its data folder
   (`%USERPROFILE%\.suveren` unless set otherwise, §4) and the saved port and
   folder settings, and starts the gateway again. Silent installs show
   no windows and open no browser.

**If an update is refused.** Before it changes anything, the installer checks that no other program keeps a Suveren
file locked and that the data folder can be used. If one of them fails, nothing is changed, no program is closed, and
the old gateway keeps running. `msiexec` ends with 1603. In a silent run the reason, with the name of the program, is
in the Application event log (source `MsiInstaller`, event 1013) and in the `/l*v` log; the installer window shows it
on screen. Close that program or correct the data folder, then start the update again. On a computer where PowerShell
is restricted, a silent update cannot look for locked files and goes on without that check.

**If an update went through but the gateway did not start.** `msiexec` ends with 0, so Intune reports success. The reason is in the Application event log
(source `Application`, event 1, "Suveren was updated, but it was not started") and in `HKCU\Software\Suveren\Installer`, value
`UpdateProblem`. Opening Suveren from the Start menu sets it up again.

**The first update from a version without this check** can still close a program that has a Suveren file open, because Windows
runs the old version's own removal. Later updates never close a program. The installer never restarts the computer.

The new connector set ships inside the new `.msi` — there's nothing separate
to update. Uninstalling stops the gateway and removes the login task; the
user's data folder is kept.

## 8. What "unsigned" means for you, concretely

- **Installed via Intune (recommended path):** your signed `.msi`, pushed
  through Intune, installs silently with no publisher warning — Intune is
  the trust boundary, not Authenticode.
- **Double-clicked directly** (not recommended, but possible): Windows
  SmartScreen shows an "Unknown publisher" warning for the *unsigned* file we
  publish. Your *signed* one (after §3) does not show this, because it now
  carries your own certificate.
- **WDAC / AppLocker:** if your policy only allows binaries signed by a
  specific set of certificates, you must sign the payload (§3) and allow your
  own certificate — the unsigned release will be blocked outright, by design.
