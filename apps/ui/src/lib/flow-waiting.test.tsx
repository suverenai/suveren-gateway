import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { fakeClient } from './device-test-kit';
import { DRAFT, T, textForCode } from './device-texts';
import { FlowWaitingNotice, FLOW_PAGE, liveFlowKind } from '../components/device/FlowWaitingBanner';
import { RecoverDriver } from './recover-driver';

const status = (recovery: Record<string, unknown>) => ({ '/auth/device/status': { body: { setUp: true, setupPending: false, signedIn: true, recovery } } });
const html = (el: JSX.Element) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);

describe('an email-link flow waiting while the person is elsewhere (after an unlock)', () => {
  it('the live flow is read from the status; none when nothing runs', async () => {
    expect(await liveFlowKind(fakeClient(status({ recoveryPending: true, kind: 'rotate', recoveryId: 'r1', handoff: 'authorised' })).client)).toBe('rotate');
    expect(await liveFlowKind(fakeClient(status({ recoveryPending: true, kind: 'set', recoveryId: 'r1' })).client)).toBe('set');
    expect(await liveFlowKind(fakeClient(status({ recoveryPending: false })).client)).toBeNull();
    // a step running with no flow yet is not a flow to go back to
    expect(await liveFlowKind(fakeClient(status({ recoveryPending: true })).client)).toBeNull();
  });

  it('the notice names the flow and links to the same page the link\'s callback goes to', () => {
    for (const [kind, text] of [['rotate', DRAFT.flowWaitingRotate], ['set', DRAFT.flowWaitingSet], ['reset', DRAFT.flowWaitingReset]] as const) {
      const h = html(<FlowWaitingNotice kind={kind} />);
      expect(h).toContain(text);
      expect(h).toContain(`href="${FLOW_PAGE[kind]}"`);
      expect(h).toContain(`>${DRAFT.flowWaitingContinue}<`);
    }
    expect(FLOW_PAGE).toEqual({ reset: '/device-setup', rotate: '/device-recovery-code', set: '/device-check-key' });
    expect(html(<FlowWaitingNotice kind={null} />)).toBe('');
  });

  it('the draft texts, word for word', () => {
    expect(DRAFT.flowWaitingRotate).toBe('Replacing your master code is waiting for you.');
    expect(DRAFT.flowWaitingSet).toBe('Turning on Touch ID is waiting for you.');
    expect(DRAFT.flowWaitingReset).toBe('A recovery is waiting for you.');
    expect(DRAFT.flowWaitingContinue).toBe('Continue');
  });
});

describe('the master-code screens never show the Connect texts for another window', () => {
  it('connect_other_session on a recover screen is the flow\'s own sentence; on Connect it stays Connect\'s', () => {
    expect(textForCode('connect_other_session', { screen: 'recover' })).toBe(DRAFT.recoverOtherWindow);
    expect(textForCode('connect_other_session', { screen: 'recover' })).not.toBe(T.connectOtherWindow);
    expect(textForCode('connect_other_session', { screen: 'connect' })).toBe(T.connectOtherWindow);
  });

  it('a replaced master code whose link was confirmed while no page was open: the resumed page goes straight on to finish', async () => {
    const f = fakeClient({ ...status({ recoveryPending: true, kind: 'rotate', recoveryId: 'r1', handoff: 'authorised', confirmCode: '586302' }), '/auth/device/rotate-root/finish': { body: { rootDid: 'd' } } });
    const d = new RecoverDriver({ client: f.client, open: () => {}, onSignedIn: async () => true }, 'rotate');
    await (d as unknown as { resume(): Promise<void> }).resume();
    expect(f.calls.filter(c => c.path === '/auth/device/rotate-root/finish')).toHaveLength(1);
    expect(f.calls.some(c => c.path.startsWith('/auth/device/rotate-root/status'))).toBe(false);
    expect((d.get() as { step: string }).step).toBe('done');
  });

  it('a resumed waiting master-code screen polls and, once the link is used, finishes (no connect_other_session after a take-over)', async () => {
    const f = fakeClient({
      ...status({ recoveryPending: true, kind: 'rotate', recoveryId: 'r1', handoff: 'waiting', confirmCode: '586302' }),
      '/auth/device/rotate-root/status': { body: { state: 'authorised' } },
      '/auth/device/rotate-root/finish': { body: { rootDid: 'd' } },
    });
    const d = new RecoverDriver({ client: f.client, open: () => {}, onSignedIn: async () => true }, 'rotate');
    await (d as unknown as { resume(): Promise<void> }).resume();
    expect(d.get()).toMatchObject({ step: 'waiting', confirmCode: '586302' });
    await (d as unknown as { poll(): Promise<void> }).poll();
    expect((d.get() as { step: string }).step).toBe('done');
  });
});
