export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Whether standard output is a terminal; absent means it is not. */
  outIsTty?: boolean;
  /** The working directory; absent means the process's. */
  cwd?: string;
  /** The clock; absent means the system's. */
  now?: () => Date;
  env: Readonly<Record<string, string | undefined>>;
  /** Standard input, read up to one character more than the limit. */
  stdin: (limit: number) => Promise<string>;
  /** Aborted by SIGINT or SIGTERM; ends the scan and closes the connection. */
  signal?: AbortSignal;
}
