/**
 * The gateway page's PageHost: the shared pages on the gateway, mapped onto react-router (filters in the query string,
 * exactly as the pages kept them before they moved) and the signed-in user of AuthContext.
 */
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { PageHost } from '@suveren/approval-card/host';
import type { HostRoute } from '@suveren/approval-card/pages-host/route';
import { useAuth } from '../../contexts/AuthContext';
import { gatewayTickets } from './tickets';
import { gatewayMandates } from './mandates';
import { gatewayApprovals } from './approvals';

function useGatewayRoute(): HostRoute {
  const [params, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  return useMemo(() => ({
    params,
    setParams: (next: URLSearchParams, o?: { replace?: boolean }) => setSearchParams(next, { replace: o?.replace }),
    navigate: (to: string) => navigate(to),
  }), [params, setSearchParams, navigate]);
}

function useGatewayViewerId(): string | null {
  return useAuth().user?.id ?? null;
}

export const gatewayPages: PageHost = {
  surface: 'computer',
  useRoute: useGatewayRoute,
  useViewerId: useGatewayViewerId,
  tickets: gatewayTickets,
  mandates: gatewayMandates,
  approvals: gatewayApprovals,
};
