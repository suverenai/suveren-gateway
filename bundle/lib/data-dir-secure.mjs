/**
 * The data folder is the person's alone (security review A7-2, A7-6).
 *
 * It holds the encrypted vault, the claim code, the connectors' databases (records, CRM, ERP, in plain SQLite), the
 * agent brief and config.json (which Authority Server, CA file and proxy the gateway trusts). Another OS user must not
 * read it, and must not have been able to put files in it before the gateway starts.
 *
 * At every start, on macOS and Linux:
 *  - a missing folder is made owner-only (0700);
 *  - a folder another user owns is refused: the gateway does not start;
 *  - a folder that others could WRITE is refused (someone may have put a config.json, a claim file or a link there
 *    already); the message says how to make it owner-only;
 *  - a folder others could only READ or enter (0755, how `start` made it up to 0.59) is made owner-only, and that is said
 *    in the log.
 * Windows: the folder takes the access rights of the person's profile; the mode bits do not apply, so nothing is checked.
 * In the Docker image (SUVEREN_CONTAINER=1) the volume's owner and mode are the host's business: nothing is checked.
 */
import { lstatSync, mkdirSync, realpathSync, statSync, chmodSync } from 'node:fs';

export class DataDirRefused extends Error {
  constructor(message) { super(message); this.name = 'DataDirRefused'; }
}

/**
 * Make sure `dataDir` exists and is owner-only. Returns a line for the log when it changed the mode, else null.
 * Throws {@link DataDirRefused} when the folder must not be used.
 */
export function secureDataDir(dataDir, { platform = process.platform, uid = process.getuid?.(), container = process.env.SUVEREN_CONTAINER === '1' } = {}) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // A container has its own users, and its data folder is a volume the host decides about (docker-compose.yml).
  if (platform === 'win32' || uid === undefined || container) return null;
  const real = realpathSync(dataDir);
  const st = statSync(real);
  if (!st.isDirectory()) throw new DataDirRefused(`The data folder ${dataDir} is not a folder.`);
  if (st.uid !== uid) {
    throw new DataDirRefused(
      `The data folder ${dataDir} belongs to another user of this computer (user id ${st.uid}), so the gateway does not use it. ` +
      `Choose a folder of your own: suveren-gateway config set data-dir <folder>.`,
    );
  }
  const mode = st.mode & 0o777;
  if (mode & 0o022) {
    throw new DataDirRefused(
      `Other users of this computer can write to the data folder ${dataDir} (mode ${mode.toString(8)}), so they could have put ` +
      `files in it. The gateway does not start. Check its contents, then make it yours alone: chmod 700 "${real}".`,
    );
  }
  if (mode & 0o077) {
    chmodSync(real, 0o700);
    return `The data folder ${dataDir} was readable by other users of this computer (mode ${mode.toString(8)}); it is now yours alone (700).`;
  }
  return null;
}

/** Is `path` a link (so writing through it would land somewhere else)? */
export function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}
