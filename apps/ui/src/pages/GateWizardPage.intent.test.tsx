// @vitest-environment jsdom
/**
 * Owner report on 0.58.0 (2026-12-29): on New mandate → Setup, the intent's starter text is only a placeholder (67f22180),
 * so the person cannot edit it: the first key clears it, and Continue stays off until they have written something.
 * "Start from this text" copies the starter text into the field so it can be edited. Unchanged, it still does not count
 * as the intent: it is signed as the person's words.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../lib/sp-client', () => ({
  spClient: {
    getCredential: async () => ({ configured: false }),
    getProfile: async () => ({ id: 'delegation@0.1' }),
    getTeamProfileConfig: async () => null,
    getGroupById: async () => null,
    listUsers: async () => [],
    aiIntentReview: async () => ({ success: false }),
  },
}));
vi.mock('../components/ContextStrip', () => ({ ContextStrip: () => null }));
vi.mock('../components/BoundsEditor', () => ({ BoundsEditor: () => null }));
vi.mock('../components/AssistantChatPanel', () => ({ AssistantChatPanel: () => null }));

import { GateWizardPage } from './GateWizardPage';
import { START_FROM_STARTER_LABEL } from '../lib/intent-placeholder';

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
afterEach(() => cleanup());

describe('intent step: the starter text can be edited', () => {
  it('shows the starter text as a placeholder, Continue off, and offers to start from it', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    expect(field().value).toBe('');
    expect(field().placeholder).toBe(HINT);
    expect(cont().disabled).toBe(true);
    expect(screen.getByRole('button', { name: START_FROM_STARTER_LABEL })).toBeTruthy();
  });

  it('"Start from this text" puts the starter text into the field as editable text', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: START_FROM_STARTER_LABEL }));
    expect(field().value).toBe(HINT);
    // Focus lands in the field, ready to edit (the button itself is gone).
    expect(document.activeElement).toBe(field());
    // The button only offers itself on an empty field: it never overwrites the person's words.
    expect(screen.queryByRole('button', { name: START_FROM_STARTER_LABEL })).toBeNull();
    // Unchanged, the starter text is not the person's intent.
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('intent-starter-unchanged')).toBeTruthy();
    // Edited, it is.
    fireEvent.change(field(), { target: { value: `${HINT}\n\nWatch out — only the sales area for now.` } });
    expect(cont().disabled).toBe(false);
    expect(screen.queryByTestId('intent-starter-unchanged')).toBeNull();
  });

  it('a restored draft equal to the starter text is still not the intent', async () => {
    sessionStorage.setItem('agentGate', JSON.stringify({ gateContent: { intent: HINT.replace(/\n/g, '\r\n') } }));
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('intent-starter-unchanged')).toBeTruthy();
    expect(cont().getAttribute('aria-describedby')).toBe('intent-starter-unchanged');
  });

  it('Continue stores the edited text as the intent', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: START_FROM_STARTER_LABEL }));
    fireEvent.change(field(), { target: { value: `${HINT} Sales only.` } });
    fireEvent.click(cont());
    expect(JSON.parse(sessionStorage.getItem('agentGate') ?? '{}').gateContent.intent).toBe(`${HINT} Sales only.`);
  });

  it('a field holding only spaces offers the button again', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    fireEvent.change(field(), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: START_FROM_STARTER_LABEL })).toBeTruthy();
    expect(cont().disabled).toBe(true);
  });

  it('typed text stays and enables Continue (no state loss)', async () => {
    open();
    await waitFor(() => expect(field()).toBeTruthy());
    fireEvent.change(field(), { target: { value: 'Help me set up the sales area.' } });
    expect(field().value).toBe('Help me set up the sales area.');
    expect(cont().disabled).toBe(false);
  });
});
