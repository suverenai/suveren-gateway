/**
 * Manual MCP connection instructions per AI client.
 *
 * These are the verified-working configs, not the MCP SDK's generic "just put
 * a URL in the config" form — several clients don't actually support that.
 * Getting this wrong means someone pastes a snippet that silently does nothing.
 *
 * Claude Desktop's settings file cannot take a URL, and its "custom
 * connectors" are reached from Anthropic's cloud (they cannot see this
 * computer). So it gets a Claude Desktop extension (.mcpb) built by the
 * gateway: one file to double-click, run on Claude Desktop's own Node.js,
 * with the gateway's own go-between inside (apps/mcp-server/bin/stdio-bridge.ts).
 * It replaced `npx mcp-remote@latest` (needed Node.js, fetched an outside
 * package each time it ran, macOS path only).
 *
 * Cloud chat apps (ChatGPT chat, Microsoft 365 Copilot, claude.ai) connect
 * from the vendor's cloud and cannot reach a gateway on this computer, so
 * they have no tab. In the ChatGPT app only its Codex part connects
 * (tested 2026-12-08).
 *
 * Shared by SetupGuide's "Connect your agent" step and the dashboard
 * first-run card's "Set it up by hand" fold (see McpConnectDetails.tsx) so
 * the two surfaces never drift apart. Wording approved 2026-12-08.
 */
export interface McpClientConfig {
  label: string;
  /** Text to copy (a command or a settings block), or null when the client gets a file instead. */
  snippet: ((endpoint: string) => string) | null;
  /** One line above the snippet or the download button. */
  intro?: string;
  /** One line below the snippet. */
  note?: string;
  /** The client installs a file the gateway builds (Claude Desktop). */
  download?: { button: string };
}

export const MCP_CONFIGS: Record<string, McpClientConfig> = {
  'claude-code': {
    label: 'Claude Code',
    snippet: (ep) => `claude mcp add --transport http suveren ${ep}/mcp`,
  },
  'claude-desktop': {
    label: 'Claude Desktop',
    snippet: null,
    download: { button: 'Suveren for Claude Desktop' },
    intro: "Download the file and double-click it. Claude Desktop shows a warning, because the file comes from this gateway, not from Anthropic's directory. Click Install. Then start a new chat.",
  },
  codex: {
    label: 'Codex',
    // ~/.codex/config.toml is shared by the Codex CLI and the Codex part of the ChatGPT app.
    snippet: (ep) => `Add to ~/.codex/config.toml:\n\n[mcp_servers.suveren]\nurl = "${ep}/mcp"\n\nOr: codex mcp add suveren --url ${ep}/mcp`,
    note: 'Also works in the Codex part of the ChatGPT app. The ChatGPT chat itself cannot connect.',
  },
  'github-copilot': {
    label: 'GitHub Copilot (VS Code)',
    // VS Code 1.141 reads its Copilot MCP servers from Copilot home
    // (`$COPILOT_HOME/mcp-config.json`, default ~/.copilot/), top-level
    // `mcpServers`; the editor's own `servers` mcp.json is the deprecated path.
    intro: 'Add this to the file ~/.copilot/mcp-config.json (on Windows: %USERPROFILE%\\.copilot\\mcp-config.json). VS Code and the Copilot command line both use it.',
    snippet: (ep) => JSON.stringify({ mcpServers: { suveren: { type: 'http', url: `${ep}/mcp` } } }, null, 2),
  },
  other: {
    // Any MCP-capable app on this computer can connect; only apps whose steps were checked get a tab of their own.
    // Label and sentence approved 2026-12-08 (option A).
    label: 'Any other AI app',
    intro: 'Works with any AI app on this computer that supports MCP. In the app\'s settings, add an MCP server with this address:',
    snippet: (ep) => `${ep}/mcp`,
  },
};

/** Render order for the tab strip — Record key order isn't a contract. */
export const MCP_CONFIG_ORDER: readonly string[] = ['claude-code', 'claude-desktop', 'codex', 'github-copilot', 'other'];
