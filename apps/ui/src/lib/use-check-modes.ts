import { useEffect, useState } from 'react';
import { deviceClient, type DeviceClient } from './device-client';
import { checkModesOf, type CheckModes } from './check-modes';
import { setHelperPlatform } from '@suveren/approval-card/lib/platform-words';

/**
 * How this computer gives a check, asked of the gateway once (never guessed). `undefined` while the answer is on its way; a refused
 * or unreachable gateway reads as no check, so no password field appears where nothing can be asked.
 */
export function useCheckModes(client: Pick<DeviceClient, 'platformCapabilities'> = deviceClient, enabled = true): CheckModes | undefined {
  const [modes, setModes] = useState<CheckModes | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void client.platformCapabilities().then(
      r => {
        // The gateway's platform names the prompt ("Touch ID" or "Windows Hello"); set before the screen renders with the answer.
        if (r.ok) setHelperPlatform((r.data as { platform?: unknown }).platform);
        if (live) setModes(checkModesOf(r.ok ? r.data : null));
      },
      () => { if (live) setModes(checkModesOf(null)); },
    );
    return () => { live = false; };
  }, [client, enabled]);
  return modes;
}
