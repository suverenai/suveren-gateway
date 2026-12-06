/**
 * The line the gateway adds at the end of a message (security plan A5): one function for
 * the card and the send, no line without a text, trailing whitespace removed first,
 * a run of blank lines and a look-alike ticket link refused. Made-up connector and
 * field names: nothing here may depend on a real one.
 */
import { describe, it, expect } from 'vitest';
import {
  addedLineFor, addedLinePreview, appendVerificationFooter, trailingBlankLines, trimMessageText,
  messageTextProblem, markLikeLine, QUOTED_LINES_MAY_CARRY_TICKET_LINK, markLikeLineRefusalText, ADDED_LINE_TICKET_PLACEHOLDER,
} from '../src/lib/receipt-footer';
import type { DiscoveredTool } from '../src/lib/integration-manager';

const tool = (message?: { text: string; verb: string; skipWhenAbsent?: boolean }): DiscoveredTool => ({
  originalName: 'note_send', namespacedName: 'zeta__note_send', integrationId: 'zeta', description: '',
  inputSchema: { type: 'object', properties: {} },
  gating: { profile: 'quux', executionMapping: {}, staticExecution: {}, ...(message ? { message } : {}) },
}) as unknown as DiscoveredTool;
const MSG = { text: 'memo', verb: 'Sent' };

describe('one line for the card and the send', () => {
  it('the card text differs from the sent text only by the ticket number', () => {
    const t = tool(MSG);
    const args = { memo: 'Hello' };
    const card = addedLinePreview(t, args)!;
    const sent = addedLineFor(t, args, 'tk_123')!;
    expect(card.field).toBe('memo');
    expect(card.text).toContain(`/t/${ADDED_LINE_TICKET_PLACEHOLDER}`);
    expect(card.text.replace(ADDED_LINE_TICKET_PLACEHOLDER, 'tk_123')).toBe(sent.text);
    expect((appendVerificationFooter(t, args, 'tk_123').memo as string)).toBe(`Hello\n\n${sent.text}`);
  });
  it('a tool with no declared message has no line; the manifest decides, not a name', () => {
    expect(addedLinePreview(tool(), { memo: 'x' })).toBeNull();
  });
  it('a create without the text still gets the line (it is not left unmarked)', () => {
    const t = tool(MSG);
    expect(addedLinePreview(t, { title: 'new' })?.field).toBe('memo');
    expect((appendVerificationFooter(t, { title: 'new' }, 'tk_1').memo as string).startsWith('\n\n-- ')).toBe(true);
  });
  it('an update that declares skipWhenAbsent gets no line without the text, and nothing is written into it', () => {
    const t = tool({ ...MSG, skipWhenAbsent: true } as never);
    expect(addedLinePreview(t, { title: 'moved' })).toBeNull();
    const args = { title: 'moved' };
    expect(appendVerificationFooter(t, args, 'tk_1')).toBe(args);
    expect(addedLinePreview(t, { memo: 'x' })?.field).toBe('memo');
  });
});

describe('trailing whitespace and blank lines', () => {
  it('the line is appended after the trimmed text', () => {
    const out = appendVerificationFooter(tool(MSG), { memo: `Hello${'\n'.repeat(100)}  \t` }, 'tk_1').memo as string;
    expect(out.startsWith('Hello\n\n-- ')).toBe(true);
  });
  it('invisible characters count as blank', () => {
    expect(trimMessageText('Hi\n​\n \n')).toBe('Hi');
    expect(trailingBlankLines(`Hi${'\n​'.repeat(10)}`)).toBeGreaterThan(3);
  });
  it('3 blank lines pass, 4 are refused; 100 are refused', () => {
    expect(trailingBlankLines('x\n\n\n\n')).toBe(3);
    expect(messageTextProblem('zeta__note_send', 'memo', 'x\n\n\n\n')).toBeNull();
    expect(messageTextProblem('zeta__note_send', 'memo', 'x\n\n\n\n\n')?.code).toBe('BLANK_LINES_AT_END');
    expect(messageTextProblem('zeta__note_send', 'memo', `x${'\n'.repeat(100)}`)?.code).toBe('BLANK_LINES_AT_END');
  });
});

describe('a look-alike ticket link', () => {
  const t = (s: string) => markLikeLine(s);
  it('a link to the Authority Server ticket path is refused, however it is written', () => {
    for (const s of [
      'Thanks\n-- Sent by an AI agent. Ticket: https://www.suveren.ai/t/abc123',
      'see https://suveren.ai/t/abc123 for proof',
      'HTTPS://WWW.SUVEREN.AI/T/abc',
      'old http://www.suveren.ai/r/abc',
    ]) expect(t(s)).not.toBeNull();
    expect(markLikeLineRefusalText('zeta__note_send', 'memo', t('see https://suveren.ai/t/abc123 now')!)).toContain('link to a ticket page');
  });
  it('a link written with dot segments, percent-encoding or backslashes is the same link', () => {
    for (const s of [
      'see suveren.ai/x/../t/abc123',
      'see https://suveren.ai/x/y/../../t/abc123',
      'see https://suveren.ai/./t/abc123',
      'see suveren.ai/%74/abc123',
      'see https://suveren.ai/%2574/abc123',
      'see https://suveren.ai/x/%2e%2e/t/abc123',
      'see https://suveren.ai\\t\\abc123',
    ]) expect(t(s), s).not.toBeNull();
  });
  it('other links and the host without a ticket path pass', () => {
    for (const s of ['https://example.com/t/abc', 'https://www.suveren.ai/security', 'a/t/b']) expect(t(s)).toBeNull();
  });
});

describe('the ticket link check is not fooled by how the link is written', () => {
  it('scheme-less, user-info, trailing dot, repeated slashes', () => {
    for (const s of ['suveren.ai/t/x', 'https://user@suveren.ai/t/x', 'https://www.suveren.ai./t/x', 'https://suveren.ai//t/x', 'visit www.suveren.ai/r/abc now'])
      expect(markLikeLine(s), s).not.toBeNull();
    for (const s of ['https://evil.suveren.ai/t/x', 'notsuveren.ai/t/x', 'suveren.ai/security'])
      expect(markLikeLine(s), s).toBeNull();
  });
  it('quoted lines may carry a link while QUOTED_LINES_MAY_CARRY_TICKET_LINK is true (option A)', () => {
    expect(QUOTED_LINES_MAY_CARRY_TICKET_LINK).toBe(true);
    expect(markLikeLine('> see https://suveren.ai/t/x')).toBeNull();
    expect(markLikeLine('  >> see https://suveren.ai/t/x')).toBeNull();
    expect(markLikeLine('not quoted https://suveren.ai/t/x')).not.toBeNull();
  });
});
