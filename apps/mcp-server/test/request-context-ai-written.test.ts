/**
 * Security plan 0.52.0, B1: a record the AI wrote under a ticket is marked
 * AI-written in the Request block, and its own title and author never reach
 * the card as the headline. Made-up connector ("notes") with other names than
 * any shipped one: the rule comes only from the manifest's `ticket` path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRequestContext, createdRecordsOf } from '../src/lib/request-context';
import { loadManifests } from '../src/lib/manifest-loader';
import { ExecutionJournal } from '../src/lib/execution-journal';
import type { IntegrationManager } from '../src/lib/integration-manager';

let dir: string;
let journal: ExecutionJournal;
const CONFIGURED = new Set(['notes']);

const RECORDS: Record<string, Record<string, unknown>> = {
  mine: { heading: 'Re: invoice', writer: 'Dana', when: '2026-12-01T10:00:00Z', text: 'sent by my AI' },
  theirs: { heading: 'Question', writer: 'Kraus', when: '2026-12-01T10:00:00Z', text: 'inbound' },
  human: { heading: 'Call with Dana', writer: 'Dana', when: '2026-12-01T10:00:00Z', text: 'hello', written_under: null },
  ai: { heading: 'Approved by phone', writer: 'Dana', when: '2026-12-01T10:00:00Z', text: 'go ahead', written_under: 't-ai' },
};

function manager(): IntegrationManager {
  const callTool = vi.fn().mockImplementation(async (_i: string, _t: string, args: Record<string, unknown>) => {
    const r = RECORDS[args.id as string];
    return r ? { content: [{ type: 'text', text: JSON.stringify(r) }] } : { content: [{ type: 'text', text: 'nf' }], isError: true };
  });
  return { getAllTools: () => [{ originalName: 'get_entry', namespacedName: 'notes__get_entry', integrationId: 'notes', description: '', inputSchema: {}, gating: null }], callTool, isBuiltin: () => false } as unknown as IntegrationManager;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's3-ctx-'));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ integrations: { notes: 'notes.json' } }));
  writeFileSync(join(dir, 'notes.json'), JSON.stringify({
    id: 'notes', name: 'Notes', version: '1.0.0', description: 'x', icon: 'x', profile: 'delegation',
    npmPackage: 'x', npmVersion: '1.0.0', mcp: { command: 'x', args: [] }, credentials: { fields: [], envMapping: {} }, oauth: null,
    context: { sources: { entry: {
      read: { tool: 'get_entry', args: { id: '$id' } },
      title: 'heading', author: 'writer', at: 'when', body: 'text', ticket: 'written_under',
    }, letter: {
      read: { tool: 'get_entry', args: { id: '$id' } },
      title: 'heading', author: 'writer', at: 'when', body: 'text',
      writtenBy: { tools: ['post_letter'], id: 'new.key' },
    } } },
    toolGating: { default: { executionMapping: {}, staticExecution: {} }, overrides: { get_entry: { category: 'read', readGovernance: 'none', readGovernanceReason: 'test' } } },
  }));
  loadManifests(dir);
  const jd = mkdtempSync(join(tmpdir(), 's3-journal-'));
  journal = new ExecutionJournal(jd);
  journal.begin({ ticketId: 't-ai', tool: 'notes__add_entry', argsHash: 'h' });
  journal.complete('t-ai', 'done');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const link = (id: string) => ({ _source: { connector: 'notes', kind: 'entry', id } });

describe('B1: a record written under a ticket is AI-written', () => {
  it('marks it, and carries neither its title nor its author', async () => {
    const { result } = await resolveRequestContext(manager(), link('ai'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', aiWritten: {} });
    expect(result).not.toHaveProperty('title');
    expect(result).not.toHaveProperty('author');
  });

  it('a ticket the journal does not know still marks it (written under SOME ticket)', async () => {
    RECORDS.other = { ...RECORDS.ai, written_under: 't-elsewhere' };
    const { result } = await resolveRequestContext(manager(), link('other'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', aiWritten: {} });
  });

  it('a record with no ticket keeps its own title and author', async () => {
    const { result } = await resolveRequestContext(manager(), link('human'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', title: 'Call with Dana', author: 'Dana' });
    expect(result).not.toHaveProperty('aiWritten');
  });
});

describe('B1: a record with no ticket id of its own, written by this gateway (manifest `writtenBy`)', () => {
  const linkLetter = (id: string) => ({ _source: { connector: 'notes', kind: 'letter', id } });
  /** What the gateway does when a call finishes: read the id from the FULL result, put it on the journal row. */
  const finish = (ticketId: string, tool: string, fullResult: Record<string, unknown>, state: 'done' | 'failed' = 'done') => {
    journal.begin({ ticketId, tool: `notes__${tool}`, argsHash: ticketId });
    journal.complete(ticketId, state, undefined, undefined, createdRecordsOf('notes', tool, { content: [{ type: 'text', text: JSON.stringify(fullResult) }] }));
  };

  it('the record the gateway wrote is marked, with no title or author', async () => {
    finish('t-post', 'post_letter', { new: { key: 'mine' } });
    const { result } = await resolveRequestContext(manager(), linkLetter('mine'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', aiWritten: {} });
    expect(result).not.toHaveProperty('author');
    expect(result).not.toHaveProperty('title');
  });

  it('a 20 KB result (cut by the result store) still marks the record', async () => {
    finish('t-big', 'post_letter', { new: { key: 'mine' }, body: 'x'.repeat(20_000) });
    const { result } = await resolveRequestContext(manager(), linkLetter('mine'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', aiWritten: {} });
  });

  it('the id may come from structured content', () => {
    expect(createdRecordsOf('notes', 'post_letter', { structuredContent: { new: { key: 'k1' } } })).toEqual([{ kind: 'letter', id: 'k1' }]);
  });

  it('a record with no journal entry is not marked, and keeps its own author', async () => {
    const { result } = await resolveRequestContext(manager(), linkLetter('theirs'), 'notes', undefined, CONFIGURED, journal);
    expect(result).toMatchObject({ status: 'ok', author: 'Kraus' });
    expect(result).not.toHaveProperty('aiWritten');
  });

  it('a result of another tool, or of a failed call, marks nothing', async () => {
    finish('t-other', 'other_tool', { new: { key: 'theirs' } });
    finish('t-bad', 'post_letter', { new: { key: 'theirs' } }, 'failed');
    const { result } = await resolveRequestContext(manager(), linkLetter('theirs'), 'notes', undefined, CONFIGURED, journal);
    expect(result).not.toHaveProperty('aiWritten');
  });
});
