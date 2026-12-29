export function startRecordText(pid: number, startTime: string): string;
export function parseStartRecord(raw: string | null | undefined, pid: number): string | null;
export function isPidAlive(pid: number | null): boolean;
export function processStartTime(pid: number): string | null;
export function processCommandLine(pid: number): string | null;
export function looksLikeGatewayCommand(commandLine: string): boolean;
export function judgePid(pid: number, recordedStartTime: string | null): 'gone' | 'ours' | 'other';
export function parsePid(raw: string | null | undefined): number | null;
