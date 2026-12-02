export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  /** Standard input, read up to one character more than the limit. */
  stdin: (limit: number) => Promise<string>;
  /** Aborted by SIGINT or SIGTERM; ends the scan and closes the connection. */
  signal?: AbortSignal;
}
