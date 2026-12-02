/**
 * The gateway page's side of the shared Mandates page (packages/approval-card/src/pages/mandates/host.ts).
 * Thin wrappers over spClient: the gateway page must look and work exactly as before the page moved.
 */
import type { MandatesHost } from '@suveren/approval-card/pages-host/mandates/host';
import { spClient } from '../sp-client';
import { useAuth } from '../../contexts/AuthContext';
import { useGatewayMandateActions } from '../../components/MandatesGatewayActions';

function useIsTeamAdmin(): boolean {
  return useAuth().activeTeam?.isAdmin === true;
}

export const gatewayMandates: MandatesHost = {
  listMine: () => spClient.getMyAttestations(),
  listTeam: (groupId) => spClient.listTeamAuthorizations(groupId),
  useIsTeamAdmin,
  getApproverKeys: (groupId, profileId) => spClient.getApproversPubkeys(groupId, profileId),
  archive: {
    list: () => spClient.getArchivedMandates(),
    set: (id, archived) => spClient.setMandateArchived(id, archived),
  },
  listReplaced: () => spClient.getReplacedMandates(),
  useActions: useGatewayMandateActions,
};
