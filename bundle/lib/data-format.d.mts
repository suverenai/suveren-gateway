/** Types for data-format.mjs (see config.d.mts for why the .mjs modules ship declarations). */

/** File name → the format number this gateway reads and writes. */
export declare const DATA_FILE_FORMATS: Readonly<Record<string, number>>;
/** The stamp's key for a file name: `version`, or `v` for the files that had `v` before V10. */
export declare function formatKey(name: string): 'version' | 'v';

/** A data file whose stamp this gateway does not know: refused, never read as empty. */
export declare class DataFileFormatError extends Error {
  constructor(path: string, found: unknown, supported: number);
  readonly path: string;
  readonly found: unknown;
  readonly supported: number;
}
/** The line the person reads. */
export declare function dataFileFormatLine(path: string, found: unknown, supported: number): string;
/** Throws DataFileFormatError when `parsed` (read from `path`) carries a stamp other than this gateway's. */
export declare function checkDataFormat(path: string, parsed: unknown, name?: string): void;

export declare function isDataFileFormatError(err: unknown): err is DataFileFormatError;
/** The start check: every listed file in `dataDir` (and `extraPaths`) this gateway does not know. Never throws for a file. */
export declare function checkDataDir(dataDir: string, extraPaths?: readonly string[]): DataFileFormatError[];
