import { ConfigurationError } from "../model/errors.ts";
import { DATABASE_VARIABLE } from "../model/report.ts";
import type { Arguments } from "./args.ts";
import { CONNECTION_STRING_START, quote, readRegularFile } from "./files.ts";
import type { Io } from "./io.ts";

export const DEFAULT_DB_SOURCE = `env:${DATABASE_VARIABLE}`;
const MAX_CONNECTION_STRING_LENGTH = 4096;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checked(value: string, from: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ConfigurationError(
      `The connection string from ${from} is empty. Provide it and try again.`,
    );
  }
  if (trimmed.length > MAX_CONNECTION_STRING_LENGTH) {
    throw new ConfigurationError(
      `The connection string from ${from} is longer than ${MAX_CONNECTION_STRING_LENGTH} characters.`,
    );
  }
  return trimmed;
}

/**
 * Whether the run asks for a database to be connected to: by a flag that only means something with
 * one, or by the default source's variable being set, however empty. A configuration file asks for
 * none, so `args` must be the flags as given.
 */
export function databaseRequested(args: Arguments, env: Io["env"]): boolean {
  return (
    args.db !== undefined ||
    args.sslCa !== undefined ||
    args.tlsNoVerify ||
    args.exposedSchemas !== undefined ||
    env[DATABASE_VARIABLE] !== undefined
  );
}

/**
 * The connection string a `--db` source names. The value is never part of a message: only the name of
 * the variable or the path of the file is.
 */
export async function resolveDatabase(source: string, io: Io): Promise<string> {
  if (source.startsWith("env:")) {
    const name = source.slice("env:".length);
    if (!VARIABLE_NAME.test(name)) {
      throw new ConfigurationError(
        "The --db source does not name an environment variable. Use env:NAME.",
      );
    }
    const value = io.env[name];
    if (value === undefined) {
      throw new ConfigurationError(
        `The environment variable ${name} is not set. Set it or choose another --db source.`,
      );
    }
    return checked(value, `the environment variable ${name}`);
  }
  if (source.startsWith("file:")) {
    const path = source.slice("file:".length);
    const text = readRegularFile(path, {
      maxBytes: MAX_CONNECTION_STRING_LENGTH * 2,
      ownerOnly: true,
    });
    return checked(text, `the file ${quote(path)}`);
  }
  if (source === "-") {
    return checked(await io.stdin(MAX_CONNECTION_STRING_LENGTH + 1), "standard input");
  }
  if (CONNECTION_STRING_START.test(source)) {
    io.err(
      "nightwell: warning: a connection string on the command line may be recorded in shell history. Use env:NAME, file:PATH or - instead.\n",
    );
    return checked(source, "--db");
  }
  throw new ConfigurationError(
    "The --db value is not a source. Use env:NAME, file:PATH or - for standard input.",
  );
}
