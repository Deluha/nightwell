import { parseArgs } from "node:util";
import { isValidLabel, LABEL_RULE, SCHEMA_NAME_PATTERN } from "../model/config.ts";
import {
  CHECK_FORMATS,
  LISTING_FORMATS,
  OUTPUT_FORMATS,
  PLAN_FORMATS,
  SEVERITIES,
  type CheckFormat,
  type OutputFormat,
  type PlanFormat,
  type Severity,
} from "../model/enumerations.ts";
import { UsageError } from "../model/errors.ts";
import { encodeForTerminal as escapeForTerminal } from "../report/encode.ts";
import { containsConnectionString } from "./files.ts";

export const COMMANDS = [
  "audit",
  "plan",
  "check",
  "snapshot",
  "render",
  "shims",
  "rules",
  "reads",
] as const;
export type Command = (typeof COMMANDS)[number];

const AUDIT_FLAGS: readonly string[] = [
  "db",
  "snapshot",
  "ssl-ca",
  "tls-no-verify",
  "exposed-schemas",
  "label",
  "config",
  "rules",
  "timeout",
  "allow-gaps",
  "no-inline-suppressions",
  "format",
  "out",
  "force",
  "quiet",
  "verbose",
  "color",
  "no-color",
];

/** The flags each command takes; every flag has one name across commands. */
export const COMMAND_FLAGS: Readonly<Record<Command, readonly string[]>> = {
  audit: AUDIT_FLAGS,
  plan: [...AUDIT_FLAGS, "no-shims"],
  check: [...AUDIT_FLAGS, "baseline", "fail-on", "trusted-ref", "update-baseline"],
  snapshot: [
    "db",
    "ssl-ca",
    "tls-no-verify",
    "timeout",
    "allow-gaps",
    "pseudonymize",
    "out",
    "force",
    "quiet",
    "verbose",
  ],
  render: ["allow-gaps", "format", "out", "force", "quiet", "verbose", "color", "no-color"],
  shims: [
    "db",
    "snapshot",
    "ssl-ca",
    "tls-no-verify",
    "timeout",
    "rules",
    "no-bypass-role",
    "allow-gaps",
    "out",
    "force",
    "quiet",
    "verbose",
    "color",
    "no-color",
  ],
  rules: ["rules", "format"],
  reads: ["format"],
};

export const UNKNOWN_OPTION = "Unknown option.";
export const UNKNOWN_COMMAND = "Unknown command.";
const MAX_TIMEOUT_SECONDS = 86_400;
const SCHEMA_NAME = new RegExp(SCHEMA_NAME_PATTERN);
const SECONDS = /^\d+(\.\d+)?$/;

export interface Arguments {
  command: Command | null;
  help: boolean;
  version: boolean;
  db: string | undefined;
  snapshot: string | undefined;
  /** The file of the CA certificate to trust, as given; the caller reads it. */
  sslCa: string | undefined;
  tlsNoVerify: boolean;
  exposedSchemas: string[] | undefined;
  label: string | null;
  /** The configuration file, as given; undefined means search upward from the working directory, or from the directory `plan` or `check` names. */
  config: string | undefined;
  /** The directory of an external rule pack, as given. */
  rules: string | undefined;
  timeoutMs: number | undefined;
  allowGaps: boolean;
  /** `audit` leaves the inline directives of the code unapplied. */
  noInlineSuppressions: boolean;
  /** `snapshot` replaces every name a person chose by a pseudonym before it writes. */
  pseudonymize: boolean;
  /** `shims` writes for services that allow no role bypassing row security. */
  noBypassRole: boolean;
  format: OutputFormat | undefined;
  /** `--format` of `plan`, which has a form of its own. */
  planFormat: PlanFormat | undefined;
  /** `plan` assumes no interim shim. */
  noShims: boolean;
  /** The directory `plan` or `check` scans, as given; undefined is the working directory. */
  directory: string | undefined;
  /** `--format` of `check`, which has forms of its own. */
  checkFormat: CheckFormat | undefined;
  /** The gate baseline `check` reads or writes, as given. */
  baseline: string | undefined;
  /** The least severity `check` fails on; it wins over the configuration file. */
  failOn: Severity | undefined;
  /** The ref `check` takes the configuration and the baseline from, as given. */
  trustedRef: string | undefined;
  /** `check` writes the baseline instead of judging the scan by it. */
  updateBaseline: boolean;
  out: string | undefined;
  force: boolean;
  quiet: boolean;
  verbose: boolean;
  /** The last of --color and --no-color; undefined when neither is given. */
  color: boolean | undefined;
  /** The report file `render` reads. */
  input: string | undefined;
  /** What `rules` does: its second word. */
  action: "list" | "explain" | undefined;
  /** The rule `rules explain` describes, as given. */
  ruleId: string | undefined;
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
        "ssl-ca": { type: "string" },
        "tls-no-verify": { type: "boolean" },
        "exposed-schemas": { type: "string" },
        label: { type: "string" },
        config: { type: "string" },
        rules: { type: "string" },
        timeout: { type: "string" },
        "allow-gaps": { type: "boolean" },
        "no-inline-suppressions": { type: "boolean" },
        pseudonymize: { type: "boolean" },
        "no-bypass-role": { type: "boolean" },
        "no-shims": { type: "boolean" },
        baseline: { type: "string" },
        "fail-on": { type: "string" },
        "trusted-ref": { type: "string" },
        "update-baseline": { type: "boolean" },
        format: { type: "string" },
        out: { type: "string" },
        force: { type: "boolean" },
        quiet: { type: "boolean" },
        verbose: { type: "boolean" },
        color: { type: "boolean" },
        "no-color": { type: "boolean" },
      },
      allowPositionals: true,
      tokens: true,
    });
  } catch (error) {
    // The parser quotes an unknown option, which may hold a connection string: that is not echoed.
    // Its other messages name only the options declared above.
    if ((error as { code?: unknown }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw usage(UNKNOWN_OPTION);
    }
    const reason =
      error instanceof Error ? error.message.split(/\.(?:\s|$)|\n/)[0] : "invalid arguments";
    throw usage(`${escapeForTerminal(reason ?? "invalid arguments")}.`);
  }
  const { values, positionals, tokens } = parsed;

  const [name, ...extra] = positionals;
  if (name !== undefined && !(COMMANDS as readonly string[]).includes(name)) {
    throw usage(UNKNOWN_COMMAND);
  }
  const command = (name as Command | undefined) ?? null;
  const [action, ruleId, ...beyond] = extra;
  if (command === "render" && !(values.help ?? false)) {
    if (extra.length === 0) throw usage("The command 'render' needs a report file.");
    if (extra.length > 1) throw usage("Unexpected argument after the report file.");
  } else if (command === "rules" && !(values.help ?? false)) {
    if (action !== "list" && action !== "explain") {
      throw usage("The command 'rules' needs 'list' or 'explain <id>'.");
    }
    if (action === "list" && ruleId !== undefined) throw usage("Unexpected argument after 'list'.");
    if (action === "explain" && ruleId === undefined) {
      throw usage("The command 'rules explain' needs a rule id.");
    }
    if (beyond.length > 0) throw usage("Unexpected argument after the rule id.");
  } else if ((command === "plan" || command === "check") && !(values.help ?? false)) {
    if (extra.length > 1) throw usage("Unexpected argument after the directory.");
  } else if (extra.length > 0) {
    throw usage("Unexpected argument after the command.");
  }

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
  if (
    values.snapshot !== undefined &&
    (values["ssl-ca"] !== undefined || values["tls-no-verify"] !== undefined)
  ) {
    throw usage("The flags --ssl-ca and --tls-no-verify cannot be used with --snapshot.");
  }
  if (values.out === "" && !values.help) {
    throw usage("The flag --out needs a path, not an empty value.");
  }
  if (command === "snapshot" && values.out === undefined && !values.help) {
    throw usage("The command 'snapshot' needs --out <file>.");
  }

  if (command === "shims" && values.out === undefined && !values.help) {
    throw usage("The command 'shims' needs --out <dir>.");
  }

  if (values.baseline === "" && !values.help) {
    throw usage("The flag --baseline needs a path, not an empty value.");
  }

  if (values["trusted-ref"] !== undefined && values["update-baseline"] && !values.help) {
    throw usage("The flags --trusted-ref and --update-baseline cannot be used together.");
  }

  if (values.force && values.out === undefined) {
    throw usage("The flag --force needs --out <file>.");
  }

  return {
    command,
    help: values.help ?? false,
    version: values.version ?? false,
    db: values.db,
    snapshot: values.snapshot,
    sslCa: values["ssl-ca"],
    tlsNoVerify: values["tls-no-verify"] ?? false,
    exposedSchemas: schemaList(values["exposed-schemas"]),
    label: label(values.label),
    config: values.config,
    rules: values.rules,
    timeoutMs: timeout(values.timeout),
    allowGaps: values["allow-gaps"] ?? false,
    noInlineSuppressions: values["no-inline-suppressions"] ?? false,
    pseudonymize: values.pseudonymize ?? false,
    noBypassRole: values["no-bypass-role"] ?? false,
    format:
      command === "plan" || command === "check"
        ? undefined
        : format(
            values.format,
            command === "rules" || command === "reads" ? LISTING_FORMATS : OUTPUT_FORMATS,
          ),
    planFormat: command === "plan" ? format(values.format, PLAN_FORMATS) : undefined,
    noShims: values["no-shims"] ?? false,
    directory: command === "plan" || command === "check" ? extra[0] : undefined,
    checkFormat: command === "check" ? format(values.format, CHECK_FORMATS) : undefined,
    baseline: values.baseline,
    failOn: oneOfFlag("fail-on", values["fail-on"], SEVERITIES),
    trustedRef: values["trusted-ref"],
    updateBaseline: values["update-baseline"] ?? false,
    out: values.out,
    force: values.force ?? false,
    quiet: values.quiet ?? false,
    verbose: values.verbose ?? false,
    color: lastColor(tokens),
    input: command === "render" ? extra[0] : undefined,
    action: command === "rules" && (action === "list" || action === "explain") ? action : undefined,
    ruleId: command === "rules" && action === "explain" ? ruleId : undefined,
  };
}

const format = <Form extends string>(
  text: string | undefined,
  forms: readonly Form[],
): Form | undefined => oneOfFlag("format", text, forms);

function oneOfFlag<Form extends string>(
  flag: string,
  text: string | undefined,
  forms: readonly Form[],
): Form | undefined {
  if (text === undefined) return undefined;
  const known = forms.find((candidate) => candidate === text);
  if (known === undefined) {
    const last = forms[forms.length - 1] ?? "";
    throw usage(`The flag --${flag} takes ${forms.slice(0, -1).join(", ")} or ${last}.`);
  }
  return known;
}

function lastColor(tokens: readonly { kind: string; name?: string }[]): boolean | undefined {
  const named = tokens.filter(
    (token) => token.kind === "option" && (token.name === "color" || token.name === "no-color"),
  );
  const last = named[named.length - 1];
  return last === undefined ? undefined : last.name === "color";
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
  if (containsConnectionString(text))
    throw usage("The flag --label does not take a connection string.");
  if (!isValidLabel(text)) throw usage(`The flag --label takes ${LABEL_RULE}.`);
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
