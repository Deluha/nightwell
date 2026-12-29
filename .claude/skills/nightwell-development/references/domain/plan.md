# Migration plan and options

The plan orders the work the ties of one report call for. It names no destination, prescribes no single
strategy and gives no estimate. The options catalogue lists kinds of replacement and examples, without
ranking or recommendation (R5): neither the order of the kinds nor that of the entries ranks them.

Both are data, loaded only from the package: `data/plan/steps.yaml` (steps, triggers, edges) and
`data/plan/options.yaml` (inclusion criteria and entries). `src/plan/` loads and computes; the report
carries the result in `plan`. Changing a step, an edge, a criterion or an entry is an ask-first item;
a change to what the plan means raises `definition_version`.

## Steps and edges

- A step is triggered `always`, by a finding of one of its `rules`, by a `facts` matcher, or by `shims`
  (when a counted tie carries one). A `facts` trigger that is not met without a complete database scan is
  `unknown`, and the step stays in the plan saying so.
- A step `resolves` rules; its findings are the ties of those rules.
- An edge (`after`) is hard without `shim`. With `when`, it holds only when one of those rules has a
  finding. With `shim` it is relaxed only when shims are assumed and every finding of `when` carries that
  shim.
- Only direct edges count: an absent step passes no order on, so every true constraint is written out.
- A step's layer is the longest path to it over the edges that hold. Steps of one layer have no order
  among them; their order in the output is that of the data, for display only.
- Suppressed ties and ties of experimental rules are left out and counted. Ties of rules no step resolves (an external pack's) are listed
  in `unplanned`.

Before the cut-over a step's text only prepares the destination: it changes, consumes, disables or removes
nothing the live source still uses. `tests/plan/cutover.test.ts` holds the shipped texts to this.

## What the loader refuses

An unknown step, rule, shim or option area; a step id used twice; a cycle over all edges; a `shim`
without `when`, or with a `when` rule the shim does not answer; a `portable` rule that is resolved or
named by a `when` or a `rules` trigger; a resolved rule the step's own trigger does not name, unless that
trigger is `always` or `shims`; any other rule of the built-in pack resolved by no step or by
two; an area or kind listed twice; entries out of name order; an area with a tie to an open source service
and no `keep_component` entry.

## Adding a step

1. Get the owner's confirmation (ask-first).
2. Add it to `data/plan/steps.yaml` with an `id`, the rules it resolves and its direct edges. A summary
   that states how the platform behaves cites an accepted source with the date read.
3. A new rule that is not `portable` is added to one step's `resolves` (and to its `rules` trigger), or the
   loader refuses the definition.
4. Add the order it must keep to the constraint table in `tests/plan/compute.test.ts`, regenerate the
   plan and report goldens and read the diffs.

## Adding an option

An entry states `name`, `url`, `licence` and the date `checked`, and passes the criteria in
`data/plan/options.yaml` on that date.

## Output

`nightwell plan [directory]` runs `audit`'s scan and prints the plan alone; the directory is the one whose
code and configuration are read. `--format` is `terminal` (default), `json` (the whole report, as `audit`
writes it) or `markdown` (a checklist). `--no-shims` computes the plan with no interim shim.

The two text forms are `src/report/plan-terminal.ts` and `src/report/plan-markdown.ts`, over `src/report/plan-view.ts`. Both
start with what was scanned, the state of each input and the coverage gaps, say which steps may be missing
when the database, the code or the project configuration was not read, and print the audit's two fixed
statements (`STATEMENTS` in `src/report/terminal.ts`). A step shows what to do, what it comes after, its
findings, its interim shims and its options. An interim shim that `installed_shims` holds is marked, in both
forms, as already on the scanned database, with its state; an installed variant of a step's shim
(`variant_of`) is named beside it. The scanned database may be either side of the move and the tool cannot
tell which, so the mark does not say that the step is done, and the plan object does not repeat the fact. Findings are grouped by rule, with the rule's title and
count: a count of ties names its tie kind, and kinds are never added together; how many portable findings are
left out is said apart. Rules come by area and id, as in the audit's summary, and subjects in code-unit order; a `possible`
finding is marked; the terminal cuts a long subject in the middle and never the mark. Without `--verbose` a rule lists its first 3 subjects in the terminal and 20 in
Markdown and says how many are left out (`SUBJECTS_LISTED` in `src/report/plan-view.ts`). Markdown adds the links
and sources. A scanned value goes through `encodeForTerminal` and, in Markdown,
stands in a code span with a computed fence. Markdown links are https addresses of shipped data only.
