import { useMemo } from 'react';
import { HeldBackList, heldReason, type HeldBackMandate, type HeldReason } from '@suveren/approval-card/mandate-screens';
import type { spClient } from '../../lib/sp-client';

/** One verdict of this gateway, as GET /api/mandate/held-back sends it. */
export type HeldRaw = NonNullable<Awaited<ReturnType<typeof spClient.getHeldBack>>>[number];

/**
 * Where the page files one verdict. The gate's "owner not confirmed" codes mean "waiting for the admin to confirm someone" only for a
 * colleague's mandate. The person's OWN mandate with that verdict names an identity that is not this computer's chain: it was given before
 * this account moved to device keys, so no device ever granted it. That is "given without your touch" (Give again), never a wait for
 * someone else (held-diagnosis 2026-12-28). The gate's decision is unchanged: the mandate stays unusable either way.
 */
export function hostHeldReason(h: Pick<HeldRaw, 'code' | 'ownerIsYou'>): HeldReason {
  const r = heldReason(h.code);
  return h.ownerIsYou && r === 'waiting_confirm' ? 'touch_missing' : r;
}

/** The reasons the page shows as a card or in "Waiting for someone else" — and therefore never as Active in the list. */
export function isHeldShown(r: HeldReason): boolean {
  return r !== 'not_received' && r !== 'ended';
}

/**
 * Screen 3 on the gateway page (approved On-hold mockup v2): the mandates this gateway holds back, as the gateway itself judged them.
 * Nothing at all when none. `held` is the page's own load of the gateway's verdicts (the list uses the same one); `titles` are the
 * mandates' own titles from the page's list (the card's name; the area only as fallback); `onGiveAgain` and `onEnd` are the page's flows.
 */
export function HeldBackHost({ held, titles, server, onGiveAgain, onEnd, onRemove, removingId }: {
  held: HeldRaw[];
  titles?: Map<string, string>;
  /** The Authority Server's name, for a mandate this computer knows only from its list. */
  server?: string;
  onGiveAgain?: (m: HeldBackMandate) => void;
  onEnd?: (m: HeldBackMandate) => void;
  /** "Remove from this computer" (C4), offered only where the gateway says the mandate is kept unused (`removable`). */
  onRemove?: (m: HeldBackMandate) => void;
  removingId?: string | null;
}) {
  const mandates = useMemo<HeldBackMandate[]>(() => held.map(h => ({
    mandateId: h.authorizationId, profileName: h.profileName, title: titles?.get(h.authorizationId) ?? h.title ?? null,
    ownerName: h.ownerName, ownerIsYou: h.ownerIsYou, reason: hostHeldReason(h), adminName: h.adminName, workspace: h.workspace,
    removable: h.removable === true,
    ...(h.listedByServer ? { listedBy: server ?? 'the Authority Server' } : {}),
  })), [held, titles, server]);
  return <HeldBackList mandates={mandates} host="gateway" onGiveAgain={onGiveAgain} onEnd={onEnd} onRemove={onRemove} removingId={removingId} />;
}
