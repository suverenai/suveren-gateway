export function findInstallScripts(nodeModules: string): Array<{ name: string; version?: string; why: string }>;
export function unallowedInstallScripts(nodeModules: string, allow?: string[]): Array<{ name: string; version?: string; why: string }>;
