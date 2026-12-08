import { useState, useCallback } from 'react';
import { MCP_CONFIGS, MCP_CONFIG_ORDER } from '../lib/mcp-connect-configs';
import { spClient } from '../lib/sp-client';

interface Props {
  mcpEndpoint: string;
}

/**
 * MCP endpoint + per-client tabs + copyable snippet (or, for Claude Desktop,
 * the extension file) — the manual fallback for connecting an AI client.
 * Shared by SetupGuide's "Connect your agent" step and the dashboard
 * first-run card's "Set it up by hand" fold, so the two never show different
 * (or differently wrong) instructions.
 */
export function McpConnectDetails({ mcpEndpoint }: Props) {
  const [configTab, setConfigTab] = useState<string>(MCP_CONFIG_ORDER[0]);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const handleCopy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  }, []);

  const handleDownload = useCallback(async () => {
    setDownloading(true);
    setDownloadError(null);
    try {
      const { file, filename } = await spClient.fetchClaudeDesktopExtension();
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  }, []);

  const config = MCP_CONFIGS[configTab];
  const snippet = config.snippet ? config.snippet(mcpEndpoint) : null;

  return (
    <div>
      <div className="gate-content-label">MCP Endpoint</div>
      <div className="mcp-endpoint">{mcpEndpoint}</div>

      <div className="mcp-tabs" role="tablist">
        {MCP_CONFIG_ORDER.map((key) => (
          <button
            key={key}
            role="tab"
            aria-selected={configTab === key}
            className={`mcp-tab${configTab === key ? ' active' : ''}`}
            onClick={() => { setConfigTab(key); setCopied(false); setDownloadError(null); }}
          >
            {MCP_CONFIGS[key].label}
          </button>
        ))}
      </div>

      {config.intro && <p className="mcp-text" data-testid="mcp-intro">{config.intro}</p>}

      {config.download && (
        <div>
          <button className="btn btn-primary btn-sm" onClick={handleDownload} disabled={downloading} data-testid="mcp-download">
            {config.download.button}
          </button>
          {downloadError && <p className="mcp-error" role="alert">{downloadError}</p>}
        </div>
      )}

      {snippet !== null && (
        <>
          <pre className="mcp-snippet">{snippet}</pre>
          {config.note && <p className="mcp-text" data-testid="mcp-note">{config.note}</p>}
          <button className="btn btn-secondary btn-sm" onClick={() => handleCopy(snippet)}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </>
      )}
    </div>
  );
}
