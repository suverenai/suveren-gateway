import { describe, it, expect, vi, beforeEach } from 'vitest';

const sp = vi.hoisted(() => ({ getShownSnapshot: vi.fn(), getProposal: vi.fn() }));
const dev = vi.hoisted(() => ({ devices: vi.fn() }));
vi.mock('../sp-client', () => ({ spClient: sp }));
vi.mock('../device-client', () => ({ deviceClient: dev }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({}) }));

const { shownSnapshotOrPhone } = await import('./tickets');

const rows = [
  { keyId: 'k-mac', kind: 'gateway' },
  { keyId: 'k-phone', kind: 'approve-app' },
];
const decision = (keyId: string, kind: string) => ({ keyId, decision: { decision: kind } });

describe('"What you saw" for an approval made on the phone', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sp.getShownSnapshot.mockResolvedValue({ status: 'off_device' });
    dev.devices.mockResolvedValue({ ok: true, status: 200, data: { rows } });
  });

  it('a local copy is returned as it is (the computer approved)', async () => {
    const ok = { status: 'ok', snapshot: {}, shownHash: 'h', storedAt: 1, verifiedLocally: true };
    sp.getShownSnapshot.mockResolvedValue(ok);
    expect(await shownSnapshotOrPhone('p1')).toBe(ok);
    expect(sp.getProposal).not.toHaveBeenCalled();
  });

  it('an approving decision signed by a phone of the own device list → decidedOn phone', async () => {
    sp.getProposal.mockResolvedValue({ id: 'p1', deviceDecisions: [decision('k-phone', 'commit')] });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device', decidedOn: 'phone' });
  });

  it('a phone that rejected, or a computer that approved, is not a phone approval', async () => {
    sp.getProposal.mockResolvedValue({ id: 'p1', deviceDecisions: [decision('k-phone', 'reject'), decision('k-mac', 'commit')] });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
  });

  it('a key that is not in the own device list is never taken for a phone', async () => {
    sp.getProposal.mockResolvedValue({ id: 'p1', deviceDecisions: [decision('k-unknown', 'commit')] });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
  });

  it('a failed read keeps the plain off-device answer', async () => {
    sp.getProposal.mockRejectedValue(new Error('down'));
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
    sp.getProposal.mockResolvedValue({ id: 'p1', deviceDecisions: [decision('k-phone', 'commit')] });
    dev.devices.mockResolvedValue({ ok: false, status: 503, code: 'x', extra: {} });
    expect(await shownSnapshotOrPhone('p1')).toEqual({ status: 'off_device' });
  });
});
