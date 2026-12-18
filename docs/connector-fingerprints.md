# Program fingerprints for company connectors

IT records one fingerprint per company connector in its policy. The gateway refuses a connector whose program no longer
matches, when it loads and again before every start, restart and respawn.

**What it shows.** A file or link in the connector's folder was edited, added, removed or renamed. **What it does not
do.** It does not stop someone who can also change IT's recorded value. It does not cover the program that runs the script
(the gateway's own Node), the gateway itself, or libraries a program loads from outside its folder. It leaves out three
system files, file modes and empty folders (see below).

## The policy key

`ConnectorFingerprints`, one text: `<id>=v1:sha256:<64 hex digits>; <id>=v1:sha256:<64 hex digits>`

- Like `ConnectorsDir`, it is read from machine-wide policy only: the registry under HKLM and the system policy file. HKCU and
  the test switches do not count.
- On Windows the policy file (`C:\ProgramData\Suveren\gateway-policy.json`) counts as IT's for these two keys only if the file
  and its folder are owned by Administrators, SYSTEM or TrustedInstaller, are not links, and the user running the gateway cannot
  change either. Otherwise (or when who owns it cannot be read) the gateway still uses the other keys in the file, as before,
  but takes neither `ConnectorsDir` nor `ConnectorFingerprints` from it, and says so in its log. (A standard user can create
  files in ProgramData.)
- On macOS and Linux the policy file counts as IT's for these two keys only if it is a real file (no link, and its folder is
  no link), root owns it and every folder above it, none of them can be written by group or others, and the user running the
  gateway cannot change the file or create files in its folder. Otherwise the gateway still uses the other keys in the file,
  as before, but takes neither `ConnectorsDir` nor `ConnectorFingerprints` from it, and says so in its log.
- A connector with no entry is refused: "IT's policy records no fingerprint for {id}. Run check-manifest and record it."
- A malformed value (empty entry, an id twice, upper-case digits, a version other than v1) refuses every company connector.
  The gateway still starts.
- A single registry text value holds about 1,023 characters in Intune's default text field: about 11 connectors.

## Recording it

`suveren-gateway check-manifest --fingerprints <ConnectorsDir>` prints the value for the whole folder. Run it where the
folder is final, after the last change, and put the output into the policy.

`suveren-gateway check-manifest` (without the flag) prints each connector's fingerprint and whether it matches the policy.

## What the fingerprint refuses to hold

A name that is not in Unicode normal form C, two names that differ only in letter case, a name ending in a space or a dot, a
Windows device name (CON, NUL, COM1 ...), a link with an absolute or backslash target, and any file that is not a plain file,
folder or link. The folder is refused with the name in the sentence, so two computers never silently disagree.

Not covered by the fingerprint, and never refused: plain files named `.DS_Store`, `Thumbs.db` and `desktop.ini`. The
operating system adds them, so refusing them would refuse most folders. The fingerprint does not notice when one of them is
added or changed. A connector must not load them. (A folder or a link with such a name is covered.)

Refused: anything named `__MACOSX` (a folder, a file or a link, at any depth). Zip files made on a Mac contain one. Remove it
before you record the value.

## What the folder must not hold

- A `node_modules` folder in the ConnectorsDir itself, or in a folder above it that is not the system's (not system-owned, or
  one the gateway's user can write to): the gateway refuses the folder, because Node would load code from there and the
  fingerprint does not cover it. A root-owned `/usr/local/lib/node_modules` does not.
- A company connector starts with HOME and USERPROFILE set to its own folder, so Node's lookup in `~/.node_modules` and
  `~/.node_libraries` reads files the fingerprint covers. A company connector must not write to the home
  folder; it uses `HAP_DATA_DIR` for what it keeps. Prefer ES modules (`import`): they never use those folders.

## Algorithm v1

See `apps/mcp-server/src/lib/program-fingerprint.ts` (header) and the test vectors `docs/program-fingerprint-v1-vectors.json`.
Files and links only (empty folders give nothing), line `F <sha256 of bytes> <path>` or `L <sha256 of the link target text>
<path>`, sorted by the UTF-8 bytes of the path, hashed with a line feed after each line. File modes are not part of it.
Line endings are not changed: a git checkout that rewrites them on Windows gives another value.

## Going back to 0.56.0

0.56.0 ignores the key. Company connectors then run without the check, as they did.
