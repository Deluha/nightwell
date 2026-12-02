import { parseArgs } from "node:util";
import { escapeForTerminal } from "../model/canonical.ts";
import { UsageError } from "../model/errors.ts";

export const COMMANDS = ["audit", "snapshot"] as const;
export type Command = (typeof COMMANDS)[number];

/** The flags each command takes; every flag has one name across commands. */
const COMMAND_FLAGS: Readonly<Record<Command, readonly string[]>> = {
  audit: ["db", "snapshot", "exposed-schemas", "label", "timeout", "allow-gaps", "out"],
  snapshot: ["db", "timeout", "allow-gaps", "out"],
};

const MAX_LABEL_LENGTH = 200;
const MAX_TIMEOUT_SECONDS = 86_400;
const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const SECONDS = /^\d+(\.\d+)?$/;

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export interface Arguments {
  command: Command | null;
  help: boolean;
  version: boolean;
  db: string | undefined;
  snapshot: string | undefined;
  exposedSchemas: string[] | undefined;
  label: string | null;
  timeoutMs: number | undefined;
  allowGaps: boolean;
  out: string | undefined;
}

const usage = (message: string): UsageError => new UsageError(message);

export function parseArguments(argv: readonly string[]): Arguments {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
        db: { type: "string" },
        snapshot: { type: "string" },
        "exposed-schemas": { type: "string" },
        label: { type: "string" },
        timeout: { type: "string" },
        "allow-gaps": { type: "boolean" },
        out: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.split(/\.(?:\s|$)|\n/)[0] : "invalid arguments";
    throw usage(`${escapeForTerminal(reason ?? "invalid arguments")}.`);
  }
  const { values, positionals } = parsed;

  const [name, ...extra] = positionals;
  if (name !== undefined && !(COMMANDS as readonly string[]).includes(name)) {
    throw usage(`Unknown command '${escapeForTerminal(name)}'.`);
  }
  const command = (name as Command | undefined) ?? null;
  if (extra.length > 0) throw usage("Unexpected argument after the command.");

  if (command !== null) {
    for (const flag of Object.keys(values)) {
      if (flag !== "help" && !COMMAND_FLAGS[command].includes(flag)) {
        throw usage(`The flag --${flag} is not accepted by '${command}'.`);
      }
    }
  }
  if (values.db !== undefined && values.snapshot !== undefined) {
    throw usage("The flags --db and --snapshot cannot be used together.");
  }
  if (command === "snapshot" && values.out === undefined && !values.help) {
    throw usage("The command 'snapshot' needs --out <file>.");
  }

  return {
    command,
    help: values.help ?? false,
    version: values.version ?? false,
    db: values.db,
    snapshot: values.snapshot,
    exposedSchemas: schemaList(values["exposed-schemas"]),
    label: label(values.label),
    timeoutMs: timeout(values.timeout),
    allowGaps: values["allow-gaps"] ?? false,
    out: values.out,
  };
}

function schemaList(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  const names = text.split(",").map((name) => name.trim());
  if (!names.every((name) => SCHEMA_NAME.test(name))) {
    throw usage("The flag --exposed-schemas takes comma-separated schema names, such as a,b.");
  }
  return names;
}

function label(text: string | undefined): string | null {
  if (text === undefined) return null;
  if (text.length > MAX_LABEL_LENGTH || hasControlCharacter(text)) {
    throw usage(
      `The flag --label takes text of at most ${MAX_LABEL_LENGTH} characters without control characters.`,
    );
  }
  return text;
}

function timeout(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const seconds = SECONDS.test(text) ? Number(text) : 0;
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) {
    throw usage(
      `The flag --timeout takes a number of seconds above 0 and at most ${MAX_TIMEOUT_SECONDS}.`,
    );
  }
  return Math.ceil(seconds * 1000);
}
