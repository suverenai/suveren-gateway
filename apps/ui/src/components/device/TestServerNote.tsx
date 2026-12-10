import { isHostedAs } from '@suveren/approval-card/lib/as-host';
import { T } from '../../lib/device-texts';
import { Notice } from './DeviceScreen';

/**
 * On the first screen and the Connect screen: says that the hosted Authority Server is a test server. Only for that
 * server (`isHostedAs`): with any other address, or before the gateway has said which one it uses, nothing is shown.
 * The page shows it to the person; it is not part of any text the AI receives.
 */
export function TestServerNote({ asUrl }: { asUrl: string | null | undefined }) {
  if (!isHostedAs(asUrl)) return null;
  return <Notice kind="info"><span data-testid="test-server-note">{T.testServerNote}</span></Notice>;
}
