# IT settings: a guide

This page is for the IT administrator who sets up Suveren's gateway on company computers.
Every key and every detail is in the [full reference](managed-settings.md).

## What IT settings do

IT settings fix gateway settings that the person using the gateway cannot change.
Typical ones: which Authority Server the gateway uses, that updates come from IT, and which team the gateway belongs to.
You write them once per computer, and the gateway reads them every time it starts.

## Where the settings go

Each system has one fixed place.
For ConnectorsDir and ConnectorFingerprints, the gateway checks that only IT can change the policy file.
Set it up yourself: only administrators may change the settings, and every user must be able to read them.
If a user cannot read them, the gateway does not start.

### Windows

Use one of two places:

- **The registry key** `HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Suveren\Gateway`, for example through Group Policy or Intune.
  Each setting is one value: text as `REG_SZ`, numbers as `REG_DWORD`.
- **The file** `C:\ProgramData\Suveren\gateway-policy.json`.
  `C:` is the drive Windows is installed on.

If both hold the same setting, the registry wins.
The gateway also reads the same key under `HKEY_CURRENT_USER`; the `HKEY_LOCAL_MACHINE` key wins over it.

Who owns it:

- The registry key: only administrators can write under `HKEY_LOCAL_MACHINE\SOFTWARE\Policies` by default. Keep it that way.
- The file: Windows lets every user create folders in `C:\ProgramData`.
  So create the `Suveren` folder yourself, as administrator, before anyone installs the gateway.
  Then allow users to read it, not to change it (SYSTEM and Administrators: full control; Users: read):

  ```
  icacls "C:\ProgramData\Suveren" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX"
  ```

If your Windows policy blocks `reg.exe` for users, the gateway reads the key with Windows PowerShell instead.
Users must then be allowed to run Windows PowerShell, or the gateway does not start.

### macOS

The file `/Library/Application Support/Suveren/gateway-policy.json`.
Owner `root`, group `wheel`; the folder `755`, the file `644`.
You can push it with your device management, or create it by hand:

```bash
sudo mkdir -p "/Library/Application Support/Suveren"
sudo chown root:wheel "/Library/Application Support/Suveren"
sudo chmod 755 "/Library/Application Support/Suveren"
# write gateway-policy.json, then:
sudo chown root:wheel "/Library/Application Support/Suveren/gateway-policy.json"
sudo chmod 644 "/Library/Application Support/Suveren/gateway-policy.json"
```

### Linux

The file `/etc/suveren/gateway-policy.json`.
Owner `root`, group `root`; the folder `755`, the file `644`.

```bash
sudo mkdir -p /etc/suveren
sudo chmod 755 /etc/suveren
# write gateway-policy.json, then:
sudo chown root:root /etc/suveren/gateway-policy.json
sudo chmod 644 /etc/suveren/gateway-policy.json
```

At every start the gateway tests on purpose whether its user can change the policy file, its folder and the connectors folder: it tries to open the file for writing and to create a file named `.suveren-write-probe-…`.
Your system refuses these attempts, and security tools may log them.
That is expected.

## The settings almost every company needs

| Key | Value | When |
|---|---|---|
| `AsUrl` | The Authority Server's address. It must start with `https://`. | Always |
| `CaFile` | The full path to your company's certificate file. | When your company has its own certificate authority |
| `InstallMethod` | `"managed"`. The gateway then offers the person no updates; new versions come from you. | Always, when you install the updates |
| `Team` | The team id. The gateway then works only for accounts in that team. | When everyone on this computer works in one team |
| `AppOrigin` | The address where people open the phone app for your own Authority Server, a bare `https://host`. | When people approve on the phone and you run your own Authority Server |
| `Port` | The port of the gateway page (default 3400), 1024 to 65535. | Only when 3400 is taken |
| `McpPort` | The port AI apps connect to (default 3430), 1024 to 65535, not the same as `Port`. | Only when 3430 is taken |

Leave out what you don't need.
A setting you write is locked; a setting you leave out stays the person's choice.
The values below are examples: replace each one with your own.

### Windows: registry

Run as administrator:

```
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v AsUrl /t REG_SZ /d "https://as.example.com" /f
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v CaFile /t REG_SZ /d "C:\ProgramData\Suveren\company-ca.pem" /f
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v InstallMethod /t REG_SZ /d "managed" /f
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v Team /t REG_SZ /d "3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f" /f
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v Port /t REG_DWORD /d 3500 /f
reg add "HKLM\SOFTWARE\Policies\Suveren\Gateway" /v McpPort /t REG_DWORD /d 3530 /f
```

Don't use variables such as `%ProgramData%` in a value; write the full path.

### Windows: file

`C:\ProgramData\Suveren\gateway-policy.json`:

```json
{
  "AsUrl": "https://as.example.com",
  "CaFile": "C:\\ProgramData\\Suveren\\company-ca.pem",
  "InstallMethod": "managed",
  "Team": "3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f",
  "Port": 3500,
  "McpPort": 3530
}
```

In this file every backslash in a path is written twice.
Save it as UTF-8 without a byte order mark (BOM), or the gateway does not start.
Notepad's "UTF-8" has none; Windows PowerShell 5.1's `Set-Content -Encoding UTF8` adds one.

### macOS

`/Library/Application Support/Suveren/gateway-policy.json`:

```json
{
  "AsUrl": "https://as.example.com",
  "CaFile": "/Library/Application Support/Suveren/company-ca.pem",
  "InstallMethod": "managed",
  "Team": "3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f",
  "Port": 3500,
  "McpPort": 3530
}
```

### Linux

`/etc/suveren/gateway-policy.json`:

```json
{
  "AsUrl": "https://as.example.com",
  "CaFile": "/etc/suveren/company-ca.pem",
  "InstallMethod": "managed",
  "Team": "3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f",
  "Port": 3500,
  "McpPort": 3530
}
```

## Where to find each value

**The Authority Server's address.**
It is the address at which your Authority Server opens in the browser, for example `https://as.example.com`.
Write only `https://` and the server name, without a trailing page.
Whoever runs your Authority Server gives it to you.

**The team id.**
Sign in to the Authority Server with an account in the team and open the **Team** page.
Under the team's name it says **Team ID**; copy that value.
Use the id, never the team's name: two teams can have the same name.

**The certificate file.**
It is your company's root certificate: the one that signed the Authority Server's certificate.
Whoever runs your company's certificate authority has it.
The file must be in PEM format: a text file that starts with `-----BEGIN CERTIFICATE-----`.
It may hold several certificates, for example the root and an intermediate one.
A binary `.cer` file can be converted with `openssl x509 -inform der -in company-ca.cer -out company-ca.pem`.
On Windows, the certificate export option "Base-64 encoded X.509 (.CER)" gives the right format.
Put the file next to the settings file, with the same owner and rights.
It must exist when the gateway starts, or the gateway does not start.
The gateway trusts this certificate in addition to the public ones it already trusts.

## How to check it worked

1. **Restart the gateway.** It reads IT settings only when it starts.
   Run `suveren-gateway restart`, or restart the computer.
2. **Ask the gateway.** Run `suveren-gateway config get` in the person's account.
   Every setting you wrote shows "(set by your IT)":

   ```
   as-url:  https://as.example.com  (set by your IT)
   ca-file: /etc/suveren/company-ca.pem  (set by your IT)
   app-origin: (not set)
   pin-tls: off
   proxy:   (not set)
   port:     3500  (set by your IT)
   mcp-port: 3530  (set by your IT)
   data-dir: /home/anna/.suveren  (default)
   team:    3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f  (set by your IT)
   ```

3. **Check the updates setting.** `InstallMethod` does not appear in `config get`.
   Open `http://localhost:3500/health` on that computer (your `Port`; 3400 if you did not set one).
   It must show `"installMethod":"managed"`.

If a value is wrong, the gateway does not start.
Its message names the setting and where it came from, for example:
`Invalid policy AsUrl ("http://as.example.com") from the policy file (/etc/suveren/gateway-policy.json): "http://as.example.com" must use https:// …`

## What the person can no longer change

- **The Authority Server.** `config set as-url` is refused; start options and environment variables are ignored.
- **The certificate file.** `config set ca-file` is refused; a certificate file of their own is ignored.
- **Updates.** The gateway offers no updates; new versions come from you.
- **The team.** The gateway works only for an account in that team.
  Another account is refused at sign-in, or the gateway locks itself.
- **The ports.** `config set port` and `config set mcp-port` are refused.

The gateway page marks these settings "set by your IT".
These locks stop changes through the gateway.
They do not stop someone who can run programs of their own on the computer: that person could start a changed copy.
Against that, block programs you have not approved.

On a computer without Touch ID, people approve by typing the unlock password into the gateway page.
An AI that controls the browser can read it there and then approve without the person.
Have these people approve on the phone.

## All settings

The [full reference](managed-settings.md) lists every key, including the proxy, the data folder and simulation mode.
