// @vitest-environment jsdom
/**
 * Owner reports on 0.58.0 (2026-12-29) and 0.59 (2026-12-30): on New mandate → Setup, the intent's starter text was a
 * placeholder, which looked like text, and the first key cleared all of it. Owner decision 2026-12-30 (option A): the
 * integration's starter text is real, editable text in the field from the start; no button. Unchanged, it still does not
 * count as the intent (it is signed as the person's words), so Continue stays off with the hint under the field.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chat = vi.hoisted(() => ({ aiConfigured: false, currentText: undefined as string | undefined }));

vi.mock('../lib/sp-client', () => ({
  spClient: {
    getCredential: async () => ({ configured: chat.aiConfigured }),
    getProfile: async () => ({ id: 'delegation@0.1' }),
    getTeamProfileConfig: async () => null,
    getGroupById: async () => null,
    listUsers: async () => [],
    aiIntentReview: async () => ({ success: false }),
  },
}));
vi.mock('../components/ContextStrip', () => ({ ContextStrip: () => null }));
vi.mock('../components/BoundsEditor', () => ({ BoundsEditor: () => null }));
vi.mock('../components/AssistantChatPanel', () => ({
  AssistantChatPanel: (p: { currentText: string }) => { chat.currentText = p.currentText; return null; },
}));

import { GateWizardPage } from './GateWizardPage';
import { INTENT_TEMPLATE } from '../lib/intent-placeholder';

const HINT = 'Why — I want to hand routine work to my AI.\n\nGoal — Prepare the mandates it needs.';

function open() {
  render(<MemoryRouter initialEntries={['/mandates/new/intent?step=3']}><GateWizardPage /></MemoryRouter>);
}
const field = () => document.querySelector('textarea.intent-textarea') as HTMLTextAreaElement;
const cont = () => screen.getByRole('button', { name: 'Continue to Review' }) as HTMLButtonElement;

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: 'delegation@0.1', domain: 'owner', groupId: 'g1', intentHint: HINT }));
});
afterEach(() => { cleanup(); chat.aiConfigured = false; chat.currentText = undefined; });

describe('intent step: the starter text is editable text in the field', () => {
  it('the starter text is in the field from the start; Continue is off and says why; no placeholder, no button', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    await waitFor(() => expect(field().value).toBe(HINT));
    expect(field().placeholder).toBe('');
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('intent-starter-unchanged')).toBeTruthy();
    expect(cont().getAttribute('aria-describedby')).toBe('intent-starter-unchanged');
    expect(screen.queryByRole('button', { name: 'Start from this text' })).toBeNull();
  });

  it('edited, the starter text is the intent: Continue on, hint gone, the edited text stored', async () => {
    open();
    await waitFor(() => expect(field().value).toBe(HINT));
    fireEvent.change(field(), { target: { value: `${HINT} Sales only.` } });
    expect(field().value).toBe(`${HINT} Sales only.`);
    expect(cont().disabled).toBe(false);
    expect(screen.queryByTestId('intent-starter-unchanged')).toBeNull();
    fireEvent.click(cont());
    expect(JSON.parse(sessionStorage.getItem('agentGate') ?? '{}').gateContent.intent).toBe(`${HINT} Sales only.`);
  });

  it('a restored intent (Back, Give again) wins over the starter text', async () => {
    sessionStorage.setItem('agentGate', JSON.stringify({ gateContent: { intent: 'Only the sales area, one mandate at a time.' } }));
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    await waitFor(() => expect(field().value).toBe('Only the sales area, one mandate at a time.'));
    expect(cont().disabled).toBe(false);
  });

  it('a restored draft equal to the starter text is still not the intent', async () => {
    sessionStorage.setItem('agentGate', JSON.stringify({ gateContent: { intent: HINT.replace(/\n/g, '\r\n') } }));
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('intent-starter-unchanged')).toBeTruthy();
  });

  it('without an integration starter text the field stays empty, with the generic template as placeholder', async () => {
    sessionStorage.setItem('agentAuth', JSON.stringify({ profileId: 'delegation@0.1', domain: 'owner', groupId: 'g1' }));
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    expect(field().value).toBe('');
    expect(field().placeholder).toBe(INTENT_TEMPLATE);
    expect(cont().disabled).toBe(true);
    fireEvent.change(field(), { target: { value: 'Help me set up the sales area.' } });
    expect(field().value).toBe('Help me set up the sales area.');
    expect(cont().disabled).toBe(false);
  });

  it('emptied, Continue is off again', async () => {
    open();
    await waitFor(() => expect(field().value).toBe(HINT));
    fireEvent.change(field(), { target: { value: '   ' } });
    expect(cont().disabled).toBe(true);
  });

  it('the AI helper is not told the unchanged starter text is the person\'s draft; once edited, it is', async () => {
    chat.aiConfigured = true;
    open();
    await waitFor(() => expect(field().value).toBe(HINT));
    await waitFor(() => expect(chat.currentText).toBe(''));
    fireEvent.change(field(), { target: { value: `${HINT} Sales only.` } });
    expect(chat.currentText).toBe(`${HINT} Sales only.`);
  });
});
