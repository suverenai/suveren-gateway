// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { setPageBound } from './bound';
import { usePhoneMandateTitles } from './approvals';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { cleanup(); setPageBound(null); vi.useRealTimers(); });

describe('the titles of the mandates on the phone\'s request list', () => {
  it('a failed read removes the earlier titles: old data is never shown as current', async () => {
    vi.useFakeTimers();
    let answer: { ok: boolean; data?: Record<string, string> } = { ok: true, data: { authz_1: 'Purchases' } };
    setPageBound({ reader: { mandateTitles: async () => answer } } as never);
    const { result } = renderHook(() => usePhoneMandateTitles(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current).toEqual({ authz_1: 'Purchases' });
    answer = { ok: false };
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(result.current).toEqual({});
  });
});
