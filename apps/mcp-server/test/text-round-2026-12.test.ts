/**
 * The owner's text round of 29 Dec 2026 (temp/1.0/text-round-2026-12-31.md, every item its recommended wording): the MCP
 * server's texts, pinned verbatim so a later edit is deliberate. Exported texts are called; a line built inline at its one
 * call site is pinned in the source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SharedState, AS_VERSIONS_UNCONFIRMED } from '../src/lib/shared-state';
import { proposalRateRefusalText } from '../src/lib/proposal-rate';
import { approvalImpossibleText, approverLeftText } from '../src/lib/guidance';
import { stoppedBeforeRunningText } from '../src/tools/commitments';
import { REFUSED_ARG_NAME_REASON } from '../src/lib/connector-limits';
import { SHIPPED_ABOVE } from '../src/lib/connector-fingerprint-texts';
import { refuseDataFolderPaths } from '../src/lib/data-folder-guard';

const SRC = join(import.meta.dirname, '..', 'src');
// A Windows checkout has CRLF line endings: compare as LF.
const read = (p: string) => readFileSync(join(SRC, p), 'utf8').replace(/\r\n/g, '\n');

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

describe('items 27 and 28 (B): the Authority Server does not fit, to the AI', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const CLOSE = 'No action under a mandate can run. Tell the person: the gateway or the Authority Server needs an update; the gateway checks again every 10 minutes.';
  const stateAnswering = async (status: number, body: unknown) => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(jsonResponse(status, body));
    const state = new SharedState('http://as.test');
    await state.checkAsCompat();
    state.asVersions.stop();
    return state;
  };

  it('27: not confirmed yet', () => {
    expect(AS_VERSIONS_UNCONFIRMED).toBe('No action can run yet: the gateway is still checking that its Authority Server fits it. It keeps checking by itself. Tell the person, and try again in a minute. No ticket was requested.');
    expect(new SharedState('http://as.test').asVersionRefusal).toBe(AS_VERSIONS_UNCONFIRMED);
  });
  it('28.1: versions do not overlap', async () => {
    const s = await stateAnswering(200, { protocolVersion: '0.6', supportedVersions: ['0.6'] });
    expect(s.asVersionRefusal).toBe(`This gateway and its Authority Server speak different protocol versions (server: [0.6]; gateway: [0.8, 0.7]). ${CLOSE}`);
  });
  it('28.2: server too old (404)', async () => {
    const s = await stateAnswering(404, {});
    expect(s.asVersionRefusal).toBe(`This Authority Server is older than every protocol version this gateway speaks. ${CLOSE}`);
  });
  it('28.3: no version list', async () => {
    const s = await stateAnswering(200, { protocolVersion: '0.6' });
    expect(s.asVersionRefusal).toBe(`This Authority Server does not say which protocol versions it speaks. ${CLOSE}`);
  });
});

describe('item 29 (B, B): an approved action interrupted by a stop', () => {
  // 29.1's "too old" sentence is replaced by the owner's later decision E5 B (text round addendum 2, 2026-12-30): one sentence
  // for "too old" and for "no kept copy", true for both.
  it('29.1 / E5 B: stopped before running (too old, or no kept copy)', () => {
    expect(stoppedBeforeRunningText('p1')).toBe("Proposal p1 was approved and its ticket was issued, but this gateway stopped before running it — nothing ran. That ticket still counts against the mandate's limits. A new attempt needs a new request and approval, and counts again.");
  });
  it('29.2 waiting for its connector', () => {
    expect(read('tools/commitments.ts')).toContain('text: `Proposal ${proposal.id} was approved and will run as soon as its connector is running. Do not call the tool again.`,');
  });
});

describe('items 19.1, 20, 30, 47: too many approvals; a hidden argument name', () => {
  const proxy = read('lib/tool-proxy.ts');
  const commitments = read('tools/commitments.ts');
  it('19.1 A: the line under recent blocks', () => {
    expect(proxy).toContain("detail: `The AI asked for too many approvals ${r.scope === 'mandate' ? 'under this mandate' : 'on this gateway'}: more than ${r.max} in ${rateSpanText(r.windowMs)}. The gateway refused the rest.`,");
  });
  it('20 B: the Blocked page line', () => {
    expect(proxy).toContain('detail: `Blocked: the request carried ${quoted}, which the gateway does not accept for an action that changes something.`,');
  });
  it('30.1 A: refusal', () => {
    expect(proxy).toContain("text: `Refused: \"${tool.namespacedName}\" may not be called with ${quoted}. Nothing was done and no ticket was requested.` }],");
  });
  it('30.2 A: tool not available now', () => {
    expect(commitments).toContain('text: `Proposal ${proposal.id}: not run — "${proposal.tool}" is not available on this gateway right now. Nothing ran and no ticket was requested.`,');
  });
  it('30.3 B: an approved request carries a refused name', () => {
    expect(commitments).toContain("text: `Proposal ${proposal.id}: blocked — the request carries ${refusedNow.map(x => `\"${x}\"`).join(', ')}, a name the gateway does not accept for a tool that changes something. ` +\n          `Nothing ran and no ticket was requested. Make a new request without it.`,");
  });
  it('47 B: the log line', () => {
    expect(REFUSED_ARG_NAME_REASON(['password'])).toBe('left out: it changes something and takes "password", which the gateway does not accept there');
  });
});

describe('item 25 (B, B): connector start errors', () => {
  it('25.1 a stray node_modules folder', () => {
    expect(SHIPPED_ABOVE('/Users/a/node_modules')).toBe('Connectors cannot start: the folder /Users/a/node_modules could feed them code that is not theirs. Remove or rename it, or ask IT.');
  });
  it('25.2 a connector setting names the data folder', () => {
    expect(() => refuseDataFolderPaths('Files', { FILES_FOLDER: '/d/.suveren' }, '/d/.suveren')).toThrow(
      new Error("Files is not started: its shared folder may not be the gateway's own data folder, or inside or around it. Choose a folder outside /d/.suveren."),
    );
  });
});

describe('item 35 (B): too many approval requests, to the AI', () => {
  it('per mandate, 10 minutes', () => {
    expect(proposalRateRefusalText({ ok: false, scope: 'mandate', max: 20, windowMs: 600_000, retryAfterMs: 7 * 60_000 })).toBe('Refused: 20 approval requests under this mandate in 10 minutes is the limit. Nothing was asked. Tell the person; the waiting ones are under **Approvals**. You can ask again in 7 minutes.');
  });
  it('per gateway, 24 hours', () => {
    expect(proposalRateRefusalText({ ok: false, scope: 'gateway', max: 300, windowMs: 86_400_000, retryAfterMs: 7 * 60_000 })).toBe('Refused: 300 approval requests on this gateway in 24 hours is the limit. Nothing was asked. Tell the person; the waiting ones are under **Approvals**. You can ask again in 7 minutes.');
  });
});

describe('items 36 (A) and 37 (A): a closed request', () => {
  it('36: the next step after the closed lead', () => {
    expect(approvalImpossibleText('p1', 'Anna left the team.')).toBe("Proposal p1 is CLOSED and will never run. The Authority Server's reason: Anna left the team. Do not wait for it. Tell the person the reason above; a new request can only be approved once what it names is done.");
  });
  it('37: an approval that no longer counts has the same lead, never "refused its ticket"', () => {
    const t = approverLeftText('p1', 'An approval on this action came from someone who is no longer in the team, so it no longer counts. Nothing ran.');
    expect(t).toBe("Proposal p1 is CLOSED and will never run. The Authority Server's reason: An approval on this action came from someone who is no longer in the team, so it no longer counts. Nothing ran. Tell the person that an approver left the team; they decide who approves it now.");
    expect(t).not.toContain('refused its ticket');
  });
});

describe('item 40 (A): "SENT BACK FOR A CHANGE" carries the gateway\'s mark', () => {
  it('in the status answer', () => {
    expect(read('tools/commitments.ts')).toContain('text: `[Suveren gateway] Proposal ${match.id} was SENT BACK FOR A CHANGE by ${who}: "${note ?? \'\'}". ` +');
  });
});

describe('item 21 (B): the deploy release mandate\'s "what it is for" sample', () => {
  it('is the person\'s statement', () => {
    const m = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'content', 'integrations', 'deploy-github.json'), 'utf8')) as { templates?: Array<{ name: string; intent: string }> };
    const t = (m.templates ?? []).find(x => x.name === 'Release to production, review');
    expect(t?.intent).toBe('My AI may propose making one build live; nothing runs until I approve it. Before I approve, I check the source commit on the repository page. Only a build made from that commit is released.');
  });
});
