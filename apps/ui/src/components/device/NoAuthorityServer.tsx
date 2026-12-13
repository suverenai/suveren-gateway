/**
 * The first screen of a gateway with no Authority Server set (there is no default). It ONLY explains how to set one:
 * the command on this computer, and that IT can preset it. No entry field on the page (an address typed here would also
 * need a restart path the page does not have yet).
 *
 * The gateway answers only /health and this page while unconfigured (control plane: middleware/as-not-configured.ts),
 * so the gate below decides from /health before anything else of the app starts.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { DeviceFrame, Notice } from '@suveren/approval-card/components/DeviceFrame';
import { setAsHost } from '@suveren/approval-card/lib/as-host';
import { NO_AS } from '../../lib/no-as-texts';
import { BrandBar } from '../TopNav';

/** true / false from /health; undefined while asking or when it does not say (an older gateway: configured). */
export function useAsConfigured(): boolean | undefined {
  const [configured, setConfigured] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let live = true;
    fetch('/health')
      .then((res) => res.json())
      .then((health: { asConfigured?: boolean; spUrl?: string | null }) => {
        // Every text names the server this gateway uses (or neutral words while none is set), from the first render on.
        setAsHost(health.spUrl);
        if (live) setConfigured(health.asConfigured !== false);
      })
      .catch(() => { if (live) setConfigured(true); }); // unreachable: the rest of the app says so, as before
    return () => { live = false; };
  }, []);
  return configured;
}

export function NoAuthorityServerScreen() {
  return (
    <>
    <BrandBar />
    <div className="device-page no-as-page">
      <DeviceFrame title={NO_AS.title}>
        <p>{NO_AS.lead}</p>
        <p>{NO_AS.how}</p>
        <div className="update-cmd-row"><code className="update-cmd">{NO_AS.command}</code></div>
        <p>{NO_AS.then}</p>
        <div className="update-cmd-row"><code className="update-cmd">{NO_AS.restart}</code></div>
        <Notice kind="info">{NO_AS.it}</Notice>
      </DeviceFrame>
    </div>
    </>
  );
}

/** Renders the app only once /health says an Authority Server is set; otherwise the screen above. */
export function AsConfiguredGate({ children }: { children: ReactNode }) {
  const configured = useAsConfigured();
  if (configured === undefined) return null;
  return configured ? <>{children}</> : <NoAuthorityServerScreen />;
}
