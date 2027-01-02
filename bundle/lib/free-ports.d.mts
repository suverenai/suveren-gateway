/** True when nothing listens on any of `ports` within `ms`; `isListening` may answer with anything truthy for "taken". */
export function waitForFreePorts(ports: ReadonlyArray<number | string>, isListening: (port: never) => unknown, ms: number): Promise<boolean>;
