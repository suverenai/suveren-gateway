/**
 * Names the Authority Server this gateway uses, before anyone signs in: the person sees which server they are about to
 * trust (a moved data folder or a reinstall could point the gateway at another one). The address is the one the gateway
 * reports (`/health` spUrl, via the auth context); nothing is shown until it is known, never a guessed server.
 */
import { asHostOf } from '@suveren/approval-card/lib/as-host';
import { useContext } from 'react';
import { AuthContext } from '../contexts/AuthContext';
import { AS_IN_USE } from '../lib/as-in-use-texts';

export function AuthorityServerInUseLine({ asUrl }: { asUrl: string | null | undefined }) {
  const host = asHostOf(asUrl);
  if (!host) return null;
  return (
    <p className="as-in-use" data-testid="as-in-use" style={{ textAlign: 'center', fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '1rem', marginBottom: 0 }}>
      {AS_IN_USE.line(host)}
    </p>
  );
}

/** From the auth context; outside one (a screen drawn on its own) it shows nothing. */
export function AuthorityServerInUse() {
  const auth = useContext(AuthContext);
  return <AuthorityServerInUseLine asUrl={auth?.asUrl} />;
}
