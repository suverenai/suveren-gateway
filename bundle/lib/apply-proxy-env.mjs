/**
 * The proxy the gateway itself uses, applied to an environment the way bundle/server.js applies it to its children
 * (IT policy first and overriding the terminal when locked, then the saved `config set proxy`, which only fills what is
 * unset; NO_PROXY from IT policy replaces the terminal's). `suveren-gateway verify-install` calls this so its server calls
 * take the same road as the gateway's. Keep in step with the proxy block of server.js.
 *
 *   proxyUrl      the effective proxy (resolveProxyUrl: IT policy, else saved), or undefined
 *   proxyLocked   IT policy locks the proxy
 *   policyNoProxy IT policy's NoProxy, or undefined
 */
export function applyProxyEnv(env, { proxyUrl, proxyLocked, policyNoProxy }) {
  if (proxyUrl) {
    if (proxyLocked) {
      delete env.http_proxy;
      delete env.https_proxy;
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
    } else {
      env.HTTP_PROXY ??= proxyUrl;
      env.HTTPS_PROXY ??= proxyUrl;
    }
  }
  if (policyNoProxy || proxyLocked) {
    delete env.no_proxy;
    delete env.NO_PROXY;
    if (policyNoProxy) env.NO_PROXY = policyNoProxy;
  }
}
