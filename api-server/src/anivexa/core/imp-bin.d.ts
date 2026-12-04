/** Resolved absolute path to the curl-impersonate-chrome binary (self-healing). */
export declare const IMP_BIN: string;

/** Resolve (and self-heal) the curl-impersonate binary path. Cached per process. */
export declare function ensureImpBin(): string;
