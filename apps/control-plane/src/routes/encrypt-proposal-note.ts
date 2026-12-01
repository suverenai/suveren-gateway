/**
 * POST /api/encrypt-proposal-note
 *
 * G5 (PE1 brief): encrypts a "change needed" note on the deciding gateway,
 * for the proposal's submitter and mandate owner. The AS cannot check the
 * note's length once it is sealed, so this route enforces the 1-500
 * character bound the wire contract assigns to the gateway.
 *
 * Body:
 *   { note: string, recipientUserIds: string[] }
 *
 * Response:
 *   { noteEncrypted: { ciphertext: string; keys: Record<userId, {ct, enc}> }, unreadableFor: string[] }
 *
 * Auth: requireAuth (session must be active).
 */
import { Router, type Request, type Response } from 'express';
import { encryptProposalNote } from '../lib/content-crypto';
import type { Vault } from '../lib/vault';
import type { DeviceReaders } from '../lib/device-readers';
import { getPublicKey, loadOrGenerateKeyPair } from '../lib/e2e-key-manager';

const MAX_NOTE_LENGTH = 500;

export function createEncryptProposalNoteRouter(vault: Vault, spUrl: string, dataDir: string, deviceReaders?: DeviceReaders): Router {
  const router = Router();

  router.post('/', async (req: Request, res: Response) => {
    const { note, recipientUserIds } = req.body as { note?: unknown; recipientUserIds?: unknown };

    if (typeof note !== 'string' || note.length === 0 || note.length > MAX_NOTE_LENGTH) {
      res.status(400).json({ error: `note must be a non-empty string up to ${MAX_NOTE_LENGTH} characters` });
      return;
    }
    if (!Array.isArray(recipientUserIds) || !recipientUserIds.every((id) => typeof id === 'string')) {
      res.status(400).json({ error: 'recipientUserIds must be a string array' });
      return;
    }

    const me = vault.getSessionUser();
    const cookie = vault.getSpCookie();
    if (!me || !cookie) {
      res.status(401).json({ error: 'No Authority Server session.' });
      return;
    }

    try {
      // Device keys: with a chain the note goes to the own verified devices (others by account key), no legacy own key needed.
      const device = deviceReaders?.active() ? { readers: deviceReaders, selfPrivateKey: (await loadOrGenerateKeyPair(vault)).privateKey } : undefined;
      const selfPublicKey = device ? (await getPublicKey(vault)) ?? undefined : undefined;
      // Fail closed: with a chain, never fall back to the legacy path (that would ask the Authority Server for the own key).
      if (device && selfPublicKey?.length !== 32) throw new Error('This gateway has no reading key of its own to encrypt with.');
      const { noteEncrypted, unreadableFor } = await encryptProposalNote(
        note,
        recipientUserIds as string[],
        { spUrl, cookie, dataDir, selfUserId: me.id, ...(device && selfPublicKey ? { selfPublicKey, device } : {}) },
      );
      res.json({ noteEncrypted, unreadableFor });
    } catch (err) {
      console.error('[Control Plane] encrypt-proposal-note error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Encryption failed' });
    }
  });

  return router;
}
