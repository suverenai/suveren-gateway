/** The signed-in session for the page sections, without an import cycle (app-host.ts sets it through bindPhoneHost). */
import type { Bound } from '../app-host';

let current: Bound | null = null;
export function setPageBound(b: Bound | null): void {
  current = b;
}
export function liveBoundOrNull(): Bound | null {
  return current;
}
/** The bound session; throws when signed out (fail visibly). */
export function pageBound(): Bound {
  if (!current) throw new Error('The app is not signed in.');
  return current;
}
