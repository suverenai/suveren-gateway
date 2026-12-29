/**
 * On Windows nobody types the first-start code: the Start-menu shortcut and the "launch after install" action both run the
 * launcher's `open-ui`, which starts the gateway and then runs the CLI's `open` — the command that puts #claim= in the address.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('Windows: every way of opening the gateway goes through `open`, which carries the claim', () => {
  it('the Start-menu shortcut and the post-install launch run the launcher with open-ui', () => {
    const wxs = read('bundle/windows/wix/Product.wxs');
    const shortcut = wxs.slice(wxs.indexOf('<Shortcut'), wxs.indexOf('/>', wxs.indexOf('<Shortcut')));
    expect(shortcut).toContain('[#LauncherCmd]');
    expect(shortcut).toContain('open-ui');
    expect(wxs).toMatch(/Id="LaunchGatewayAfterInstall"[\s\S]*?open-ui/);
  });
  it('open-ui starts the gateway and then runs the CLI `open`', () => {
    const cmd = read('bundle/windows/launcher.cmd');
    const body = cmd.slice(cmd.indexOf('\n:open_ui'), cmd.indexOf('\n:run_foreground'));
    expect(body.indexOf('start --detach')).toBeGreaterThan(-1);
    expect(body).toMatch(/suveren-gateway\.js" open\r?\n/);
    expect(body.indexOf('start --detach')).toBeLessThan(body.search(/suveren-gateway\.js" open\r?\n/));
  });
  it('the CLI `open` builds the address with a single-use opener, never the code itself (it goes on the browser\'s command line)', () => {
    const cli = read('bundle/bin/suveren-gateway.js');
    const open = cli.slice(cli.indexOf('async function openUi'), cli.indexOf('function printHelp'));
    expect(open).toContain("const fragment = openerFragment(DATA_DIR) || (os === 'linux' ? '' : touchOpenerFragment(DATA_DIR));");
    expect(open).not.toMatch(/url = base \+ claimFragment/);
    expect(cli).toMatch(/case 'open':\s+await openUi\(\)/);
  });
});
