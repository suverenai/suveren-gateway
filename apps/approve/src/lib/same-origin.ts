/** Same server? Compared by origin, so a trailing slash or letter case in the address never breaks pairing. www.x and x stay different. */
export function sameAsOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
