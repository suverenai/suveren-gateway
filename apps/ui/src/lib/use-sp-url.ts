import { useEffect, useState } from 'react';
import { asHostOf, DEFAULT_AS_HOST } from '@suveren/approval-card/lib/as-host';

/** The Authority Server's address as the gateway reports it (`/health` → `spUrl`); '' until known or when unreadable. */
export function useSpUrl(): string {
  const [spUrl, setSpUrl] = useState('');
  useEffect(() => {
    let live = true;
    fetch('/health').then(r => r.json()).then((d: { spUrl?: unknown }) => { if (live && typeof d.spUrl === 'string') setSpUrl(d.spUrl); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return spUrl;
}

/** Where a team admin enables an area and names who may give its mandates: the team's area settings on the Authority Server. */
export function teamSettingsHref(spUrl: string, groupId: string | null | undefined): string | undefined {
  if (!spUrl || !groupId) return undefined;
  return `${spUrl.replace(/\/$/, '')}/dashboard/groups/${encodeURIComponent(groupId)}?tab=profiles`;
}

/** DRAFT: the link text next to an admin's "not enabled" line. */
export const ENABLE_IN_TEAM_SETTINGS = 'Open the team settings';

/** Where "Create Account" on the sign-in page leads: suveren.ai's sign-up (as always), or the same page on the company's own server. */
export const HOSTED_GET_STARTED = 'https://www.suveren.ai/get-started';
export function getStartedHref(spUrl: string): string {
  if (asHostOf(spUrl) === DEFAULT_AS_HOST) return HOSTED_GET_STARTED;
  return `${new URL(spUrl).origin}/get-started`;
}
