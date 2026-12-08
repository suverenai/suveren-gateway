/**
 * The environment for a child process: the parent's, with the gateway's own
 * values put in and some names taken out.
 *
 * On Windows, environment names are case-insensitive: `node_extra_ca_certs`
 * and `NODE_EXTRA_CA_CERTS` are the same variable. A plain
 * `{ ...process.env, NODE_EXTRA_CA_CERTS: x }` keeps a lower- or mixed-case
 * copy someone set next to the gateway's own, and which of the two the child
 * sees is then up to Node's handling of duplicates. Here every spelling of a
 * name the gateway sets or removes is dropped first, so only the gateway's
 * value reaches the child. Elsewhere names are case-sensitive and only the
 * exact name is replaced.
 *
 * `overrides`: name → value to set, or `undefined` to remove that name.
 */
export function childEnv(base, overrides, platform = process.platform) {
  const out = { ...base };
  if (platform === 'win32') {
    const names = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
    for (const key of Object.keys(out)) {
      if (names.has(key.toUpperCase())) delete out[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}
