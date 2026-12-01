/**
 * The phone's side of the shared Mandates page (packages/approval-card/src/pages/mandates/host.ts).
 * Reads the Authority Server only, through the session's client (liveBound().api). A part the phone cannot serve is left out.
 */
import type { MandatesHost } from '@suveren/approval-card/pages-host/mandates/host';

export const phoneMandates: MandatesHost = {};
