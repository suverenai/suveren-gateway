/**
 * Per-page-load profile fetch, shared by every surface that renders a
 * profile-driven label (approval card, receipt card, proposal args). One
 * cache keyed by whatever the caller holds — a full profile id or a short
 * name ("sales" → its newest version) — so the same profile is fetched once
 * however many cards reference it.
 */
import { useEffect, useState } from 'react';
import type { AgentProfile } from '@hap/core';
import { newestOfArea } from '@hap/core/profile-choice';
import { hostData } from '../host';

const profileCache = new Map<string, Promise<AgentProfile | null>>();

export function loadProfile(ref: string): Promise<AgentProfile | null> {
  let p = profileCache.get(ref);
  if (!p) {
    p = (async () => {
      try {
        let id = ref;
        if (!ref.includes('@')) {
          const all = await hostData().listProfiles();
          const newest = newestOfArea(ref, all);
          if (!newest) return null;
          id = newest.id;
        }
        return (await hostData().getProfile(id)) as AgentProfile;
      } catch {
        profileCache.delete(ref); // a failure is not kept: the next reader asks again
        return null;
      }
    })();
    profileCache.set(ref, p);
  }
  return p;
}

/** The profile, or null while loading / when it cannot be fetched (old grant,
 *  unknown id). Callers fall back to the plain field name in that case —
 *  never guess a field's meaning from its name. */
export function useProfile(ref: string | undefined): AgentProfile | null {
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  useEffect(() => {
    let live = true;
    if (ref) void loadProfile(ref).then(p => { if (live) setProfile(p); });
    return () => { live = false; };
  }, [ref]);
  return profile;
}
