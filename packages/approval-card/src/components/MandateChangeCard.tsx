/**
 * The card for an AI-proposed change to a mandate (signed-off mockup,
 * temp/mandate-change-mockup): one card, only what changes. Old crossed out, new
 * bold, tagged. The AI adds no text of its own: the intent shows only as a
 * labelled word diff, the facts below come from the gateway, and nothing is
 * editable inline — "Change it myself" opens the form.
 */
import { useEffect, useState } from 'react';
import type { ChangeRow, ChangeTag, MandateDiff, WordPart } from '@hap/core/mandate-change';
import { hostData } from '../host';
import { CardOwnTitle } from './SummaryLine';
import {
  changeSummaryLine, dateText, gatewayFacts, lastsUntilMeaning, modeMeaning, modeWord, rowLabel, rowMeaning, rowValue, staysLines, tagClass, valueName, waitingWarning,
  type ChangeArgs, type ChangeFacts,
} from '../lib/mandate-change-view';
import { useSourceManifests } from '../lib/source-manifests';
import { useAreaCatalog } from '../lib/area-catalog';
import type { NameSources } from '../lib/display-names';

/** The gateway's own names for codes on the card: document sources (manifests) and areas (the profile catalog). */
function useChangeNames(): NameSources {
  return { manifests: useSourceManifests(), catalog: useAreaCatalog() };
}

function Tag({ tag }: { tag: ChangeTag }) {
  return <span className={`mc-tag ${tagClass(tag)}`} data-testid="change-tag">{tag}</span>;
}

/** What the change allows, in one sentence from the gateway: never the AI's words. */
function Meaning({ text }: { text: string }) {
  return <p className="mc-meaning" data-testid="change-meaning">{text}</p>;
}

function Row({ row, manifests }: { row: ChangeRow; manifests: NameSources }) {
  if (row.added || row.removed) {
    return (
      <div className="mc-row" data-testid="change-row" data-field={row.field}>
        <span className="mc-name">{rowLabel(row)}</span><span /><Tag tag={row.tag} />
        <div className="mc-list">
          {(row.added ?? []).map((v) => <span key={`a-${v}`} className="mc-add">{valueName(row, v, manifests)}</span>)}
          {(row.removed ?? []).map((v) => <span key={`r-${v}`} className="mc-rem">{valueName(row, v, manifests)}</span>)}
        </div>
        <Meaning text={rowMeaning(row, manifests)} />
      </div>
    );
  }
  return (
    <div className="mc-row" data-testid="change-row" data-field={row.field}>
      <span className="mc-name">{rowLabel(row)}</span>
      <span className="mc-val">
        {row.before !== null && <><span className="mc-old">{rowValue(row, row.before)}</span><span className="mc-arrow">→</span></>}
        <span className="mc-new">{rowValue(row, row.after)}</span>
      </span>
      <Tag tag={row.tag} />
      <Meaning text={rowMeaning(row, manifests)} />
    </div>
  );
}

export function WordDiff({ parts }: { parts: WordPart[] }) {
  return (
    <p className="mc-intent">
      {parts.map((p, i) => (p.kind === 'same' ? <span key={i}>{p.text}</span> : p.kind === 'add' ? <ins key={i}>{p.text}</ins> : <del key={i}>{p.text}</del>))}
    </p>
  );
}

/** The differences, used by the card and the form's review step. */
export function MandateChangeDiff({ diff, intentByAi }: { diff: MandateDiff; intentByAi: boolean }) {
  const manifests = useChangeNames();
  const hasRows = diff.rows.length > 0 || !!diff.mode || !!diff.lastsUntil;
  const intentLabel = (head: string) => (intentByAi ? `${head} · words proposed by the AI` : head);
  return (
    <>
      {hasRows && (
        <>
          <p className="mc-lab">What would change</p>
          {diff.rows.map((r) => <Row key={`${r.section}-${r.field}`} row={r} manifests={manifests} />)}
          {diff.mode && (
            <div className="mc-row" data-testid="change-row" data-field="mode">
              <span className="mc-name">How it runs</span>
              <span className="mc-val"><span className="mc-old">{modeWord(diff.mode.before)}</span><span className="mc-arrow">→</span><span className="mc-new">{modeWord(diff.mode.after)}</span></span>
              <Tag tag={diff.mode.tag} />
              <Meaning text={modeMeaning(diff.mode.tag)} />
            </div>
          )}
          {diff.lastsUntil && (
            <div className="mc-row" data-testid="change-row" data-field="lasts-until">
              <span className="mc-name">Lasts until</span>
              <span className="mc-val"><span className="mc-old">{dateText(diff.lastsUntil.before)}</span><span className="mc-arrow">→</span><span className="mc-new">{dateText(diff.lastsUntil.after)}</span></span>
              <Tag tag={diff.lastsUntil.tag} />
              <Meaning text={lastsUntilMeaning(diff.lastsUntil.tag)} />
            </div>
          )}
        </>
      )}
      {diff.intent && (
        <div className="mc-block" data-testid="change-intent">
          <p className="mc-lab">{intentLabel(hasRows ? 'Why it\'s for' : 'What would change')}</p>
          <WordDiff parts={diff.intent} />
          {!hasRows && <p className="mc-note">The limits stay as they are.</p>}
        </div>
      )}
    </>
  );
}

export function MandateChangeBody({ proposalId, args, areaTitle, headline, ownTitle, onChangeMyself, editBusy, editError }: {
  proposalId: string;
  args: ChangeArgs;
  /** The area's name, in the type line. */
  areaTitle: string;
  /** "Change the mandate for Email": the action and the area (lib/mandate-proposal.ts). */
  headline: string;
  /** The mandate's own title, which the person gave it; on its own line, labelled. */
  ownTitle?: string;
  /** Absent when the host has no mandate screen to open: the button is then not shown. */
  onChangeMyself?: () => void;
  editBusy: boolean;
  editError: string | null;
}) {
  const diff = args.change;
  const manifests = useChangeNames();
  const [facts, setFacts] = useState<ChangeFacts | null>(null);
  const [factsReady, setFactsReady] = useState(false);
  useEffect(() => {
    let live = true;
    hostData().getProposalPreview(proposalId)
      .then((r) => {
        if (!live) return;
        if (r.status === 'ok' && 'body' in r && r.body.structured) setFacts(r.body.structured as unknown as ChangeFacts);
      })
      .catch(() => {})
      .finally(() => { if (live) setFactsReady(true); });
    return () => { live = false; };
  }, [proposalId]);

  if (!diff) return <p className="msg-error" data-testid="change-unreadable">This change cannot be read. Reject it and ask the AI again.</p>;
  const factLines = gatewayFacts(facts, diff, manifests);
  // Before the local read answers, say nothing: it must not flash the unknown-waiting sentence.
  const warning = factsReady ? waitingWarning(facts ? facts.waiting : null) : null;
  const stays = staysLines(diff, manifests);
  const summary = changeSummaryLine(diff, manifests);
  return (
    // No inner black "Waiting for you" bar: the panel already says it (UI review, DEC-88). The kind is the card's quiet type line.
    <div className="mc-card mc-flat" data-testid="mandate-change-card" style={{ order: 6 }}>
      <div className="mc-in">
        <div className="av3-type" data-testid="change-type"><span className="av3-mtag">Change to a mandate</span><span className="av3-area">{areaTitle}</span></div>
        <h2 className="av3-title" data-testid="change-title">{headline}</h2>
        {ownTitle && <CardOwnTitle text={ownTitle} />}
        {summary && <p className="sum-line" data-testid="mandate-summary">{summary}</p>}
        <p className="mc-sub">Your AI proposes this through your Setup mandate.</p>
        <MandateChangeDiff diff={diff} intentByAi />
        {(factLines.length > 0 || diff.versionMove) && (
          <div className="mc-block" data-testid="change-facts">
            <p className="mc-lab">From your gateway</p>
            {diff.versionMove && (
              <p className="mc-fact" data-testid="change-version">This mandate is on an older version of the area. It moves to the newest one.</p>
            )}
            {factLines.map((l) => <p key={l} className="mc-fact" data-testid="change-fact">{l}</p>)}
          </div>
        )}
        {warning && <div className="mc-warn" data-testid="change-warning">{warning}</div>}
        {stays.length > 0 && (
          <details className="mc-details" data-testid="change-stays">
            <summary>Stays the same ({stays.length})</summary>
            <ul>{stays.map((l) => <li key={l}>{l}</li>)}</ul>
          </details>
        )}
        {onChangeMyself && (
          <div className="mc-edit">
            <button type="button" className="av3-link" data-testid="change-it-myself" onClick={onChangeMyself} disabled={editBusy}>
              {editBusy ? 'Opening…' : 'Change it myself'}
            </button>
            {editError && <p className="msg-error">{editError}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
