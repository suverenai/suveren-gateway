/**
 * Execution-journal reader (control-plane side). The MCP server's
 * execution-journal.ts WRITES `execution-journal.json`; this READS it for
 * the AU5 "what really happened" card (GET /proposal-status/:id/outcome).
 *
 * Plaintext, like proposal-submission-store.ts and the journal itself — same
 * reasoning: no content, just ticket ids, a tool name, and an outcome label
 * (plus, since AU4, a connector's own refusal sentence, already shown to the
 * agent/approver elsewhere). Mirrors denials-reader.ts's role for
 * denial-log.ts, minus the encryption (the journal has none).
 */
import { readFileSync, statSync } from 'node:fs';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { join } from 'node:path';

export interface JournalEntryView {
  ticketId: string;
  proposalId?: string;
  tool: string;
  argsHash: string;
  /** `requested` (v0.8): the ticket was asked for, nothing has started yet. */
  state: 'requested' | 'intent' | 'done' | 'failed';
  outcome?: 'refused' | 'changed' | 'not_run';
  detail?: string;
  startedAt: number;
  finishedAt?: number;
  pid: number;
}

/**
 * The last parse, kept per file. The MCP server writes the journal to a temp file and renames it over this one, so every write
 * gives a new inode: a cached parse is used only while inode, size and mtime are all unchanged, i.e. for the very same file. A
 * page asks once per card (the Tickets page: one per ticket); without this each ask parsed the whole journal again.
 */
const parsed = new Map<string, { key: string; entries: JournalEntryView[] }>();

/** Load raw journal entries from the data dir. Missing/unreadable file ⇒ []. */
export function loadJournalEntries(dataDir: string): JournalEntryView[] {
  const path = join(dataDir, 'execution-journal.json');
  try {
    const st = statSync(path, { bigint: true });
    const key = `${st.ino}:${st.size}:${st.mtimeNs}`;
    const hit = parsed.get(path);
    if (hit && hit.key === key) return hit.entries;
    const file = JSON.parse(readFileSync(path, 'utf-8')) as { entries?: JournalEntryView[] };
    checkDataFormat(path, file);
    const entries = file.entries ?? [];
    parsed.set(path, { key, entries });
    return entries;
  } catch (err) {
    if (isDataFileFormatError(err)) throw err; // a newer gateway's journal: refused, never shown as "nothing ran"
    parsed.delete(path);
    return [];
  }
}

/** The newest row for a proposal — mirrors ExecutionJournal.findByProposal. */
export function findLatestByProposal(dataDir: string, proposalId: string): JournalEntryView | undefined {
  const rows = loadJournalEntries(dataDir).filter(e => e.proposalId === proposalId);
  return rows[rows.length - 1];
}
