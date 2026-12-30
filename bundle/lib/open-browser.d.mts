export interface BrowserLaunch {
  cmd: string;
  args: string[];
  /** Fed to the command's stdin (macOS: the AppleScript with the address). */
  stdin?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  options: Record<string, any>;
}
export function browserLaunch(input: { os: string; base: string; fragment: string; handoff: (target: string) => string | null }): BrowserLaunch;
