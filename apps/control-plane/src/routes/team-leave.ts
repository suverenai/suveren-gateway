/**
 * /api/team-leave — a member leaves the team with their own signed leave (team approval S2). Behind the page session and the auth
 * guard, only on a gateway with a device chain. All logic is in lib/team-leave.ts; the page sends nothing that is signed.
 *
 *   POST /:teamId     the leave, signed by this computer's device key (no touch: a leave only removes power)
 *
 * An answer is { ok: true, ... } or { ok: false, code } with a neutral code the page maps to its words.
 */
import { Router, type Response } from 'express';
import { JoinRefusal } from '../lib/team-join';
import type { TeamLeave } from '../lib/team-leave';

export function createTeamLeaveRouter(c: TeamLeave): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!c.active()) { res.status(409).json({ ok: false, error: 'not_set_up', code: 'not_set_up' }); return; }
    next();
  });
  router.post('/:teamId', async (req, res: Response) => {
    try { res.json({ ok: true, ...(await c.leave(req.params.teamId)) }); } catch (err) {
      if (err instanceof JoinRefusal) { res.status(err.status).json({ ok: false, error: err.code, code: err.code, ...err.extra }); return; }
      console.error('[Control Plane] /api/team-leave failed:', err instanceof Error ? err.name : 'error');
      res.status(500).json({ ok: false, error: 'internal', code: 'internal' });
    }
  });
  return router;
}
