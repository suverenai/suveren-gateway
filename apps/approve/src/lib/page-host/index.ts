/**
 * The phone's PageHost: the shared pages (Tickets, Mandates, Approvals) on the phone. Filters live in memory per page
 * (the phone has no URL per page); `navigate` opens the gateway paths the phone has a screen for (set by App.tsx).
 */
import { useMemo, useState } from 'react';
import type { PageHost } from '@suveren/approval-card/host';
import type { HostRoute } from '@suveren/approval-card/pages-host/route';
import { liveBoundOrNull } from './bound';
import { phoneTickets } from './tickets';
import { phoneMandates } from './mandates';
import { phoneApprovals } from './approvals';

let navigator: (to: string) => void = () => { /* no screen for it */ };
/** App.tsx sets how a gateway path (e.g. "/tickets?mandate=…") opens on the phone. */
export function setPhoneNavigator(fn: (to: string) => void): void {
  navigator = fn;
}

function usePhoneRoute(): HostRoute {
  const [params, setParamsState] = useState(() => new URLSearchParams());
  return useMemo(() => ({
    params,
    setParams: (next: URLSearchParams) => setParamsState(new URLSearchParams(next)),
    navigate: (to: string) => navigator(to),
  }), [params]);
}

export const phonePages: PageHost = {
  surface: 'phone',
  useRoute: usePhoneRoute,
  useViewerId: () => liveBoundOrNull()?.userId ?? null,
  tickets: phoneTickets,
  mandates: phoneMandates,
  approvals: phoneApprovals,
};
