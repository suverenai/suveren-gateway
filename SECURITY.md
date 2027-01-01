# Security policy

## Report a vulnerability privately

Please do not report a vulnerability in a public issue, pull request or discussion.

Report it on this repository's **Security** tab: click **Report a vulnerability**.
Only the maintainers can see the report.

## What to include

- The gateway version. The gateway page shows it at the top, next to the name.
- What an attacker can do, and what they need first (an account, a team role, network access).
- Steps to reproduce, or a proof of concept.
- Whether you have told anyone else.

Do not test against accounts or data that are not yours.

## What happens next

Confirmed problems are fixed in a new version. We do not promise a time for an answer or a fix.

We agree the publication date with you. With your consent, we name you in the release notes.

## Supported versions

Security fixes go into the current release only. If you run an older one, please update.

## Known limits

A harmful connector is not fully contained. Each connector runs as you, so another program running as you can still get at a running connector on some systems. Since 0.59.0 the easy routes are closed: credentials are not in the environment a shipped connector starts with; custom and company connectors still get them there. A shipped connector whose files were changed does not start; on an npm install, a program running as you can also change the list it is checked against. Full separation is planned for a later release.

The phone app's checks run in code loaded from its web address (app.suveren.ai, or your company's own server). Whoever controls that address could ship code that approves, gives a mandate or adds a device with one Face ID touch, without showing you what it signs. The gateway still runs exactly the action it prepared; the phone cannot change that action's content. A signed app that does not depend on its host comes later.

The other known limits are in [docs/security.md](docs/security.md).

## No bug bounty

There is no paid bug bounty.
