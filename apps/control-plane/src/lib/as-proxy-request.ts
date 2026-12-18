/**
 * What the /api proxy does to each request on its way to the Authority Server (the `proxyReq` hook). The ORDER matters: writing a body
 * sends the request's headers, so everything that must be in them (the timeout, the removal of the page session's secrets and the
 * browser's cookie, the device `Authorization`) is done FIRST and the body is written LAST. A body that was read in front of the proxy
 * (a resolve the legacy guard had to judge) is put back on the request by `fixRequestBody`, exactly as parsed.
 */
import type { ClientRequest, IncomingMessage } from 'node:http';
import { fixRequestBody } from 'http-proxy-middleware';
import { scrubProxyRequest } from './proxy-headers';

export function asProxyRequestHandler(o: { timeoutMs: number; spCookie: () => string | null }) {
  return (proxyReq: ClientRequest, req: IncomingMessage): void => {
    // Not the `proxyTimeout` option: it aborts, an aborted request raises no error, and the caller never gets an answer.
    proxyReq.setTimeout(o.timeoutMs, () => {
      proxyReq.destroy(Object.assign(new Error('Authority Server did not answer'), { code: 'ETIMEDOUT' }));
    });
    // The server-side AS session cookie replaces whatever the browser sent; the page session's secrets never leave this process.
    scrubProxyRequest(proxyReq, o.spCookie());
    // LAST: this writes the body, and with it the headers.
    if ((req as IncomingMessage & { bodyParsedForProxy?: boolean }).bodyParsedForProxy) fixRequestBody(proxyReq, req as never);
  };
}
