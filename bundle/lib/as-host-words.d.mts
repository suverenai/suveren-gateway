export declare const HOSTED_AS_HOST: 'suveren.ai';
/** Null for none or an address that does not parse: there is no default server. */
export declare function asHostOf(url: string | undefined | null): string | null;
export declare function asHostText(text: string, host: string | null): string;
