import { describe, it, expect, vi, beforeEach } from 'vitest';

const sp = vi.hoisted(() => ({ getShownSnapshot: vi.fn() }));
const dev = vi.hoisted(() => ({ decidedOnPhone: vi.fn() }));
vi.mock('../sp-client', () => ({ spClient: sp }));
vi.mock('../device-client', () => ({ deviceClient: dev }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({}) }));

const { shownSnapshotOrPhone } = await import('./tickets');

// The signature check is the control plane's (apps/control-plane device-pairing.test.ts, "decidedOnPhone"): the page asks it and
// trusts nothing the Authority Server lists.
describe('"What you saw" for an approval made on the phone', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sp.getShownSnapshot.mockResolvedValue({ status: 'off_device' });
  });

  it('a local copy is returned as it is (the computer approved)', async () => {
    const ok = { status: 'ok', snapshot: {}, shownHash: 'h', storedAt: 1, verifiedLocally: true };
    sp.getShownSnapshot.mockResolvedValue(ok);
    expect(await shownSnapshotOrPhone('p1')).toBe(ok);
    expect(dev.decidedOnPhone).not.toHaveBeenCalled();
  });

  it('a decision the control plane verified as a phone commit -> decidedOn phone', async () => {
    dev.decidedOnPhone.mockResolvedValue({ ok: true, status: 200, data: { onPhone: true } });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device', decidedOn: 'phone' });
    expect(dev.decidedOnPhone).toHaveBeenCalledWith('p1');
  });

  it('a decision the control plane did not verify (forged, a computer key, a reject) is never a phone approval', async () => {
    dev.decidedOnPhone.mockResolvedValue({ ok: true, status: 200, data: { onPhone: false } });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
  });

  it('a failed or odd answer keeps the plain off-device answer', async () => {
    dev.decidedOnPhone.mockRejectedValue(new Error('down'));
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
    dev.decidedOnPhone.mockResolvedValue({ ok: false, status: 503, code: 'x', extra: {} });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
    dev.decidedOnPhone.mockResolvedValue({ ok: true, status: 200, data: {} });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
  });
});
