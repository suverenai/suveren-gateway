/**
 * The Mandates page on the phone: the gateway's own page (packages/approval-card/src/pages/mandates), one UI for every device.
 * The list, the tabs, the filters, the area groups, the limits with their use and the tickets under a mandate come from the Authority
 * Server (lib/page-host/mandates.ts). What lives only on the computer is left out: "+ New mandate", Edit, Extend, Copy, Archive.
 * End is the phone's own signed end: the app hands in what its check verified, and opens its End screen.
 */
import { useMemo } from 'react';
import { MandatesPage as SharedMandatesPage } from '@suveren/approval-card/pages/mandates/MandatesPage';
import { HeldBackList, NotReceivedNote, heldReason, type HeldBackMandate } from '@suveren/approval-card/mandate-screens';
import type { OwnMandate, HeldOwn } from '../lib/mandate-end';
import { PhoneMandatesContext, type PhoneMandatesBridge } from '../lib/page-host/mandates';
import { Notice } from './Frame';

export interface MandatesPageProps {
  /** The mandates the phone's own check let it end (lib/mandate-end.ts `readOwnMandates`). */
  own: OwnMandate[];
  /** What the phone's check holds back (shown on hold, not in the list). */
  held?: HeldOwn[];
  /** Notes about mandates ended on another device. */
  notes?: string[];
  nowSeconds?: number;
  /** Opens the End screen for one mandate. */
  onEnd: (m: OwnMandate) => void;
}

export function MandatesPage({ own, held = [], notes = [], nowSeconds, onEnd }: MandatesPageProps) {
  const bridge = useMemo<PhoneMandatesBridge>(() => {
    // The phone's own check holds these back (mockup v2, cases 3-5: the card carries the words, no button), and a give from this phone
    // that no computer took in after 10 minutes is a calm note (case 2).
    const heldCards: HeldBackMandate[] = held.map((h) => ({ mandateId: h.authorizationId, profileName: h.profileName, title: h.title, ownerName: null, ownerIsYou: true, reason: heldReason(h.code), adminName: null }));
    const pending = own.filter((m) => m.notReceivedBy && m.givenHereAt);
    const now = nowSeconds ?? Math.floor(Date.now() / 1000);
    return {
      own,
      onEnd,
      heldIds: new Set(held.map((h) => h.authorizationId)),
      afterHeader: notes.length > 0 ? <>{notes.map((n) => <Notice key={n} kind="info">{n}</Notice>)}</> : undefined,
      nodes: heldCards.length > 0 || pending.length > 0 ? (
        <div data-testid="phone-held">
          {pending.map((m) => <NotReceivedNote key={`nr-${m.authorizationId}`} title={m.title} device={m.notReceivedBy!} minutes={Math.max(10, Math.floor((now - m.givenHereAt!) / 60))} />)}
          <HeldBackList mandates={heldCards} host="phone" />
        </div>
      ) : undefined,
    };
  }, [own, held, notes, nowSeconds, onEnd]);
  return (
    <PhoneMandatesContext.Provider value={bridge}>
      <SharedMandatesPage />
    </PhoneMandatesContext.Provider>
  );
}
