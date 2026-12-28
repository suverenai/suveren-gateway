/**
 * The journal is parsed once per version of the file, not once per card: the Tickets page asks for every ticket's outcome. A
 * write (temp file + rename, as the MCP server does) must be read at once; a cached parse is never served for a changed file.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLatestByProposal, loadJournalEntries } from '../src/lib/execution-journal-reader';

const write = (dir: string, entries: unknown[]) => {
  const tmp = join(dir, 'execution-journal.json.tmp');
  writeFileSync(tmp, JSON.stringify({ entries }));
  renameSync(tmp, join(dir, 'execution-journal.json'));
};
const row = (state: string, outcome?: string) => ({ ticketId: 't1', proposalId: 'p1', tool: 'erp__create_quote', argsHash: 'h', state, ...(outcome ? { outcome } : {}), startedAt: 1, pid: 1 });

describe('execution journal reader', () => {
  it('the same file is parsed once; every rewrite is read at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ej-'));
    try {
      expect(findLatestByProposal(dir, 'p1')).toBeUndefined();
      write(dir, [row('intent')]);
      const first = loadJournalEntries(dir);
      expect(loadJournalEntries(dir)).toBe(first);   // the very same parse
      expect(findLatestByProposal(dir, 'p1')?.state).toBe('intent');
      write(dir, [row('failed', 'not_run')]);         // a new file (temp + rename)
      expect(findLatestByProposal(dir, 'p1')).toMatchObject({ state: 'failed', outcome: 'not_run' });
      rmSync(join(dir, 'execution-journal.json'));
      expect(loadJournalEntries(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
