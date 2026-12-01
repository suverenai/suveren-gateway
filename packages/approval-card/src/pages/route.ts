/**
 * The page's place in the host's navigation, without react-router: the gateway page maps it onto its router, the phone app
 * onto its own screen state. Filters live in `params`, so a filter chosen on one page survives a reload where the host can.
 */
export interface HostRoute {
  /** The page's query parameters (filters, tabs). */
  params: URLSearchParams;
  /** Replace the parameters (a filter change). `replace` keeps the browser history clean on the gateway. */
  setParams(next: URLSearchParams, o?: { replace?: boolean }): void;
  /** Open another page of the host by its gateway path (e.g. "/tickets?mandate=…"). The phone maps the paths it has; others do nothing. */
  navigate(to: string): void;
}
