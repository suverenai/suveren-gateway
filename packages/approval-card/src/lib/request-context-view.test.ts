/**
 * AU10 — pure view-model builders for the Request + History blocks
 * (doc/au10-request-context.md §3). Asserts the contract's own exact
 * strings where it specifies them.
 */
import { describe, it, expect } from 'vitest';
import { requestBlockView, historyBlockView, splitBodyPreview, REQUEST_LINKED_TAG, HISTORY_LABEL } from './request-context-view';
import type { RequestResult, HistoryResult } from '../types';

describe('requestBlockView', () => {
  it('none — "No request linked."', () => {
    const view = requestBlockView({ status: 'none' });
    expect(view.state).toBe('none');
    expect(view.note).toContain('No request linked');
  });

  it('unreadable — names the reason', () => {
    const result: RequestResult = { status: 'unreadable', reason: 'unknown connector' };
    const view = requestBlockView(result);
    expect(view.note).toBe('Request: link not readable (unknown connector).');
  });

  it('not_found — "this message no longer exists"', () => {
    const view = requestBlockView({ status: 'not_found' });
    expect(view.note).toContain('no longer exists');
  });

  it('ok — meta line, title, attribution all present', () => {
    const result: RequestResult = {
      status: 'ok', connector: 'mail', kind: 'message', implicit: false,
      author: 'J. Kraus', at: '2026-10-14T09:55:00Z', title: 'RF 55 Stillstand', body: 'line1',
      chain: [],
    };
    const view = requestBlockView(result);
    expect(view.state).toBe('ok');
    expect(view.metaLine).toContain('from J. Kraus');
    expect(view.title).toBe('RF 55 Stillstand');
    expect(view.attribution).toBe('— from J. Kraus, not checked');
  });

  it('ok — a long body is split into a preview + "more"', () => {
    const body = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    const result: RequestResult = { status: 'ok', connector: 'mail', kind: 'message', implicit: false, body, chain: [] };
    const view = requestBlockView(result);
    expect(view.bodyFirst?.split('\n')).toHaveLength(6);
    expect(view.bodyMore).toContain('line 9');
  });

  it('a short body has no "more"', () => {
    const { first, more } = splitBodyPreview('one\ntwo');
    expect(first).toBe('one\ntwo');
    expect(more).toBeUndefined();
  });

  it('implicit (sourceFromArg) is carried through for the component to label differently', () => {
    const result: RequestResult = { status: 'ok', connector: 'mail', kind: 'message', implicit: true, chain: [] };
    expect(requestBlockView(result).implicit).toBe(true);
  });

  // AU10 F3 — "Linked by the AI" regardless of implicit/explicit (an
  // implicit link is still the AI's own choice of what it answers).
  it('F3 — the tag is "Linked by the AI" for an EXPLICIT _source link', () => {
    const result: RequestResult = { status: 'ok', connector: 'mail', kind: 'message', implicit: false, chain: [] };
    const view = requestBlockView(result);
    expect(view.tag).toBe(REQUEST_LINKED_TAG);
    expect(view.tag).toBe('Linked by the AI');
    expect(view.implicitNote).toBeUndefined();
  });

  it('F3 — the SAME tag "Linked by the AI" for an IMPLICIT (sourceFromArg) link, plus an explanatory note', () => {
    const result: RequestResult = { status: 'ok', connector: 'mail', kind: 'message', implicit: true, chain: [] };
    const view = requestBlockView(result);
    expect(view.tag).toBe('Linked by the AI');
    expect(view.implicitNote).toBeTruthy();
  });

  it('F3 — no tag at all for none/unreadable/not_found (nothing to credit the AI for)', () => {
    expect(requestBlockView({ status: 'none' }).tag).toBeUndefined();
    expect(requestBlockView({ status: 'unreadable', reason: 'x' }).tag).toBeUndefined();
    expect(requestBlockView({ status: 'not_found' }).tag).toBeUndefined();
  });
});

describe('historyBlockView', () => {
  it('no_customer_link', () => {
    const view = historyBlockView({ status: 'no_customer_link' });
    expect(view.state).toBe('no_customer_link');
    expect(view.items).toEqual([]);
  });

  it('no_match (e.g. free-mail sender, no connector matches the key type)', () => {
    const view = historyBlockView({ status: 'no_match' });
    expect(view.state).toBe('no_match');
    expect(view.items).toEqual([]);
  });

  it('unreachable — names the connector', () => {
    const result: HistoryResult = { status: 'unreachable', connectorIds: ['crm'] };
    const view = historyBlockView(result);
    expect(view.note).toContain('crm');
    expect(view.note).toContain('not reachable');
  });

  it('ok with zero items reads as "nothing in the last few days", not an error', () => {
    const result: HistoryResult = { status: 'ok', matches: [{ connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de', items: [] }], unreachableConnectorIds: [] };
    const view = historyBlockView(result);
    expect(view.state).toBe('empty');
  });

  // AU10 F2 — the label must be present in EVERY state, not just 'ok': the
  // reader must always know who produced the block.
  it('F2 — the label is present in every state', () => {
    const cases: HistoryResult[] = [
      { status: 'no_customer_link' },
      { status: 'no_match' },
      { status: 'unreachable', connectorIds: ['crm'] },
      { status: 'ok', matches: [{ connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de', items: [] }], unreachableConnectorIds: [] }, // -> 'empty'
      { status: 'ok', matches: [{ connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de', items: [{ title: 't' }] }], unreachableConnectorIds: [] }, // -> 'ok'
    ];
    const states = cases.map((c) => historyBlockView(c).state);
    expect(states).toEqual(['no_customer_link', 'no_match', 'unreachable', 'empty', 'ok']);
    for (const c of cases) {
      const view = historyBlockView(c);
      expect(view.label).toBe(HISTORY_LABEL);
      expect(view.label).toBe('Read by the gateway — same customer, not matched to this request');
    }
  });

  it('ok — items sorted newest-first across connectors, with the match note', () => {
    const result: HistoryResult = {
      status: 'ok',
      matches: [{
        connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'bavaria-umform.de',
        items: [
          { title: 'older', at: '2026-10-10T00:00:00Z', author: 'T. Berger' },
          { title: 'newer', at: '2026-10-13T00:00:00Z', author: 'L. Leitner' },
        ],
      }],
      unreachableConnectorIds: [],
    };
    const view = historyBlockView(result);
    expect(view.state).toBe('ok');
    expect(view.items.map((i) => i.title)).toEqual(['newer', 'older']);
    expect(view.matchNotes[0]).toContain('bavaria-umform.de');
    expect(view.matchNotes[0]).toContain('matched by email domain');
  });

  it('an AI-written item gets the exact contract wording, regardless of its own author field', () => {
    const result: HistoryResult = {
      status: 'ok',
      matches: [{
        connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de',
        items: [{ title: 'Logged reply', author: 'someone else', at: '2026-10-13T14:20:00Z', aiWritten: { at: Date.parse('2026-10-13T14:20:00Z') } }],
      }],
      unreachableConnectorIds: [],
    };
    const view = historyBlockView(result);
    expect(view.items[0].aiWritten).toBe(true);
    expect(view.items[0].attribution).toContain('Written by the AI via Suveren');
    expect(view.items[0].attribution).toContain('not checked');
    expect(view.items[0].attribution).not.toContain('someone else');
  });

  it('a normal (non-AI) item is attributed to its own author, quoted "not checked"', () => {
    const result: HistoryResult = {
      status: 'ok',
      matches: [{ connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de', items: [{ title: 't', author: 'L. Leitner' }] }],
      unreachableConnectorIds: [],
    };
    const view = historyBlockView(result);
    expect(view.items[0].attribution).toBe('— from L. Leitner, not checked');
    expect(view.items[0].aiWritten).toBe(false);
  });

  it('partial reachability: ok items still render, with an unreachable note', () => {
    const result: HistoryResult = {
      status: 'ok',
      matches: [{ connectorId: 'crm', matchedKeyType: 'email_domain', matchedKeyValue: 'x.de', items: [{ title: 't' }] }],
      unreachableConnectorIds: ['other-crm'],
    };
    const view = historyBlockView(result);
    expect(view.state).toBe('ok');
    expect(view.unreachableNote).toContain('other-crm');
  });
});

describe('requestBlockView: a record the AI wrote (B1)', () => {
  const ai: RequestResult = {
    status: 'ok', connector: 'notes', kind: 'entry', implicit: false, at: '2026-12-01T10:00:00Z',
    body: 'approved by phone, go ahead', aiWritten: {}, chain: [{ aiWritten: true, at: '2026-12-01T09:00:00Z', body: 'earlier' }],
  };
  it('the headline is the gateway\'s own data and says the AI wrote it', () => {
    const v = requestBlockView(ai);
    expect(v.metaLine).toContain('notes');
    expect(v.metaLine).toContain('written by your AI');
    expect(v.tag).toBe('Written by the AI');
    expect(v.title).toBeUndefined();
  });
  it('even a title and an author sent along never become the headline', () => {
    const v = requestBlockView({ ...ai, title: 'Call with Dana', author: 'Dana' } as RequestResult);
    expect(v.title).toBeUndefined();
    expect(v.metaLine).not.toContain('Dana');
    expect(v.attribution).not.toContain('Dana');
  });
  it('the AI\'s text is folded, not the first thing read', () => {
    const v = requestBlockView(ai);
    expect(v.bodyFirst).toBe('');
    expect(v.bodyMore).toBe('approved by phone, go ahead');
  });
  it('a chain hop the AI wrote has no author either', () => {
    expect(requestBlockView({ ...ai, chain: [{ aiWritten: true, author: 'Dana', body: 'x' } as never] }).chain[0].author).toBeUndefined();
  });
  it('a record without the mark is unchanged', () => {
    const { aiWritten: _a, ...plain } = ai as Extract<RequestResult, { status: 'ok' }>;
    const v = requestBlockView({ ...plain, title: 'Hello', author: 'Kraus' });
    expect(v.title).toBe('Hello');
    expect(v.tag).toBe('Linked by the AI');
  });
});

describe('R3-1: a colleague\'s request — request and history are not read on this computer', () => {
  it('request and history say "not available on this computer"; the shape is one the card draws', async () => {
    const { isRequestContext } = await import('./request-context-view');
    expect(requestBlockView({ status: 'not_this_computer' }).note).toMatch(/not available on this computer/i);
    expect(historyBlockView({ status: 'not_this_computer' }).note).toMatch(/not available on this computer/i);
    expect(historyBlockView({ status: 'not_this_computer' }).items).toEqual([]);
    expect(isRequestContext({ request: { status: 'not_this_computer' }, history: { status: 'not_this_computer' } })).toBe(true);
  });
});
