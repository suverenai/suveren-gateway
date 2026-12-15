/**
 * Where the gateway's OWN bundled content sits, found from where the running code sits, never from an environment name.
 *
 * An installed gateway (npm package, Windows installer, Docker image) has this shape:
 *
 *     <install>/dist/mcp-server/http.mjs     the running code
 *     <install>/content/integrations/        the shipped manifests
 *     <install>/content/connector-locks/     the shipped connector lock
 *     <install>/content/guides/              the default guides
 *     <install>/profiles/                    the profile catalog
 *
 * Under IT policy the environment may not choose these (bundle/server.js removes the names, and a folder named in the
 * environment of a MCP server started on its own must pass the trust check), but the install's own folders are always
 * used: a per-user install is owned by the person, and refusing its own files would leave the gateway with no profiles.
 * Only a run from source or from a development build (not this layout) has no bundled folders: undefined.
 */
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export interface BundledPaths {
  root: string;
  profiles: string;
  manifests: string;
  connectorLocks: string;
  guides: string;
}

/** The install's own folders, from the folder the running code is in (`here`), or undefined when this is not an installed layout. */
export function bundledPaths(here: string = import.meta.dirname ?? __dirname): BundledPaths | undefined {
  if (basename(here) !== 'mcp-server' || basename(dirname(here)) !== 'dist') return undefined;
  const root = resolve(here, '..', '..');
  const manifests = join(root, 'content', 'integrations');
  if (!existsSync(join(manifests, 'index.json'))) return undefined;
  return {
    root,
    profiles: join(root, 'profiles'),
    manifests,
    connectorLocks: join(root, 'content', 'connector-locks'),
    guides: join(root, 'content', 'guides'),
  };
}
