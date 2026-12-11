/**
 * Start a gateway over for another account (see bundle/lib/reset-pending.mjs for the whole story): the page only writes a marker
 * and the process stops; the data is moved aside at the next start, before any file is opened, and all or nothing.
 * This file lets the control plane (which also applies a waiting marker when it is started on its own) share that code.
 */
export { writeResetMarker, applyPendingReset, keepSettingsAfterMove, RESET_MARKER, SETTINGS_FILE } from '../../../../bundle/lib/reset-pending.mjs';
