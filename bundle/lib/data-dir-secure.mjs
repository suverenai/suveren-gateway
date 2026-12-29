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
 *  - a folder every user could WRITE (the "other" write bit) is refused: someone may have put a config.json, a claim
 *    file or a link there already; the message says how to make it owner-only;
 *  - a folder others could read or enter, or its group write to (0755, or 0775 under a umask of 002, how `start` made it
 *    up to 0.59; the group is then usually the person's own), is made owner-only, and that is said in the log. A file
 *    system that keeps no modes (FAT, SMB) cannot be changed: that is said too, and the gateway starts.
 * Windows: the folder takes the access rights of the person's profile; the mode bits do not apply, so nothing is checked.
 * In the Docker image (SUVEREN_CONTAINER=1) the volume's owner and mode are the host's business: nothing is checked.
 */
import { mkdirSync, realpathSync, statSync, chmodSync } from 'node:fs';

export class DataDirRefused extends Error {
  constructor(message) { super(message); this.name = 'DataDirRefused'; }
}

/**
 * Make sure `dataDir` exists and is owner-only. Returns a line for the log when it changed the mode, else null.
 * Throws {@link DataDirRefused} when the folder must not be used.
 */
export function secureDataDir(dataDir, { platform = process.platform, uid = process.getuid?.(), container = process.env.SUVEREN_CONTAINER === '1' } = {}) {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new DataDirRefused(`The data folder ${dataDir} cannot be made (${err?.code ?? err}): is something else there, or a link to nowhere?`);
  }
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
  if (mode & 0o002) {
    throw new DataDirRefused(
      `Every user of this computer can write to the data folder ${dataDir} (mode ${mode.toString(8)}), so they could have put ` +
      `files in it. The gateway does not start. Check its contents, then make it yours alone: chmod 700 "${real}".`,
    );
  }
  if (mode & 0o077) {
    try { chmodSync(real, 0o700); } catch (err) {
      return `The data folder ${dataDir} is open to others (mode ${mode.toString(8)}) and its file system does not let the gateway change that (${err?.code ?? err}). Keep it on a disk only you use.`;
    }
    if ((statSync(real).mode & 0o077) !== 0) {
      return `The data folder ${dataDir} is open to others (mode ${mode.toString(8)}) and its file system keeps no modes. Keep it on a disk only you use.`;
    }
    return `The data folder ${dataDir} was open to other users of this computer (mode ${mode.toString(8)}); it is now yours alone (700).`;
  }
  return null;
}
