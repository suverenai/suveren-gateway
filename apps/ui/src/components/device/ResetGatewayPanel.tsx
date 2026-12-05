import { useEffect, useState } from 'react';
import { deviceClient } from '../../lib/device-client';

/**
 * Start this gateway over for another account. Offered only where an unlock password is set: the password confirms it, and the
 * data is MOVED aside, never deleted. With no password set the page points to the terminal command instead.
 */
export function ResetGatewayPanel() {
  const [passwordSet, setPasswordSet] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [state, setState] = useState<{ busy: boolean; error?: string; done?: string }>({ busy: false });

  useEffect(() => { void deviceClient.passwordStatus().then(r => setPasswordSet(r.ok ? r.data.passwordSet : null)); }, []);
  if (passwordSet === null) return null;

  if (!passwordSet) {
    return (
      <p className="form-hint" style={{ marginTop: '1rem' }}>
        To use this gateway for another account, start over in a terminal on this computer: <code>suveren-gateway reset-data</code>
      </p>
    );
  }
  if (state.done) {
    return <p className="form-hint" style={{ marginTop: '1rem' }}>Done. The gateway has stopped. When you start it again, the old data is set aside (not deleted) and it starts empty, for the new account.</p>;
  }
  const confirm = async () => {
    setState({ busy: true });
    const r = await deviceClient.resetData(password);
    if (r.ok) { setState({ busy: false, done: 'yes' }); return; }
    setState({ busy: false, error: r.code === 'wrong_password' ? 'That password is not right.' : 'Could not start over.' });
  };
  return (
    <div style={{ marginTop: '1rem' }}>
      {!open ? (
        <button className="btn btn-ghost" onClick={() => setOpen(true)}>Start over for someone else</button>
      ) : (
        <div className="card" style={{ margin: 0 }}>
          <p style={{ fontSize: '0.875rem' }}>
            Start this gateway over for someone else? Everything is set aside in a folder, not erased. Type the unlock password to go on.
          </p>
          <input className="form-input" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} disabled={state.busy} />
          {state.error && <div className="form-hint" role="alert">{state.error}</div>}
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '0.75rem' }}>
            <button className="btn btn-ghost" onClick={() => { setOpen(false); setPassword(''); }} disabled={state.busy}>Cancel</button>
            <button className="btn btn-outline-strong" onClick={() => void confirm()} disabled={state.busy || !password}>Set aside and stop</button>
          </div>
        </div>
      )}
    </div>
  );
}
