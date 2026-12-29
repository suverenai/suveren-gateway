/**
 * A daily count spans every version of one area, as the Authority Server counts it since AS 0.6.2 (security review
 * A6-1: the area is the profile id without its version). Measured on a real AS + gateway + CRM
 * (temp/1.0/small-bugs-report.md): after a mandate moved from customers@0.9 to @0.10 with 2 of 2 writes used, the AS
 * refused the third write, but the gateway's own count (the AI's start message, the change card's facts) said 0/2.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionLog } from '../src/lib/execution-log';
import { getConsumptionState } from '../src/lib/consumption';
import type { EnrichedAuthorization } from '../src/lib/shared-state';
import type { AgentProfile } from '@hap/core';

const AREA = 'github.com/humanagencyprotocol/hap-profiles/customers';
const NOW = Math.floor(Date.now() / 1000);

let dir: string;
let log: ExecutionLog;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'suveren-log-versions-')); log = new ExecutionLog(dir); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('ExecutionLog: one count per area, across versions', () => {
  it('as the gateway records it: the path is the versioned profile id', () => {
    for (let i = 0; i < 2; i++) {
      log.record({ profileId: `${AREA}@0.9`, path: `${AREA}@0.9`, timestamp: NOW - 60, execution: { action_type: 'write' } });
    }
    expect(log.sumByWindow(`${AREA}@0.10`, `${AREA}@0.10`, '_count', 'daily', NOW, ['write'])).toBe(2);
  });

  it('writes under @0.9 count for the mandate on @0.10', () => {
    for (let i = 0; i < 2; i++) {
      log.record({ profileId: `${AREA}@0.9`, path: 'owner', timestamp: NOW - 60, execution: { action_type: 'write' } });
    }
    expect(log.sumByWindow(`${AREA}@0.10`, 'owner', '_count', 'daily', NOW, ['write'])).toBe(2);
    expect(log.sumByWindow(`${AREA}@0.9`, 'owner', '_count', 'daily', NOW, ['write'])).toBe(2);
  });

  it('another area never counts, even one whose name begins the same', () => {
    log.record({ profileId: `${AREA}@0.9`, path: 'owner', timestamp: NOW - 60, execution: { action_type: 'write' } });
    log.record({ profileId: `${AREA}-archive@0.9`, path: 'owner', timestamp: NOW - 60, execution: { action_type: 'write' } });
    log.record({ profileId: 'github.com/other/hap-profiles/customers@0.9', path: 'owner', timestamp: NOW - 60, execution: { action_type: 'write' } });
    expect(log.sumByWindow(`${AREA}@0.10`, 'owner', '_count', 'daily', NOW, ['write'])).toBe(1);
  });

  it('sums too: amounts under the older version count toward the newer one', () => {
    log.record({ profileId: `${AREA}@0.9`, path: 'owner', timestamp: NOW - 60, execution: { amount: 40 } });
    log.record({ profileId: `${AREA}@0.10`, path: 'owner', timestamp: NOW - 30, execution: { amount: 2 } });
    expect(log.sumByWindow(`${AREA}@0.10`, 'owner', 'amount', 'daily', NOW)).toBe(42);
  });
});

describe('getConsumptionState: the mandate on the newer version shows the area\'s use', () => {
  it('2 writes under @0.9, a mandate on @0.10 with write_daily_max 2: 2 / 2', () => {
    for (let i = 0; i < 2; i++) {
      log.record({ profileId: `${AREA}@0.9`, path: `${AREA}@0.9`, timestamp: NOW - 60, execution: { action_type: 'write' } });
    }
    const profile = { boundsSchema: { fields: {
      write_daily_max: { type: 'number', displayName: 'Daily write limit', boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['write'] },
    } } } as unknown as AgentProfile;
    const auth = { profileId: `${AREA}@0.10`, path: `${AREA}@0.10`, frame: { write_daily_max: 2 } } as unknown as EnrichedAuthorization;
    const [entry] = getConsumptionState(auth, log, profile);
    expect(entry).toMatchObject({ field: 'write_daily_max', current: 2, limit: 2 });
  });
});
