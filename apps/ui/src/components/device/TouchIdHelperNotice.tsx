import { useEffect, useState } from 'react';
import { deviceClient, type DeviceClient } from '../../lib/device-client';
import { isMacBrowser, touchIdNoticeOf } from '../../lib/touch-id-notice';
import { Notice } from '@suveren/approval-card/components/DeviceFrame';

/** The notice for a Mac whose Touch ID program is missing or damaged (lib/touch-id-notice.ts), read from the capabilities. */
export function TouchIdHelperNotice({ client = deviceClient }: { client?: DeviceClient }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void client.platformCapabilities().then(r => { if (live) setText(touchIdNoticeOf(r.ok ? r.data : null, isMacBrowser())); });
    return () => { live = false; };
  }, [client]);
  return text ? <div data-testid="touch-id-helper-notice"><Notice kind="error">{text}</Notice></div> : null;
}
