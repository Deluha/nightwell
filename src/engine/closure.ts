import {
  CONFIDENCES,
  PROPAGATING_CATEGORIES,
  confidenceRank,
  type Category,
  type Confidence,
  type Target,
} from "../model/enumerations.ts";
import type { FactBase } from "../model/facts.ts";
import { compareText } from "../model/canonical.ts";
import { qualifiedName, subjectDisplay, subjectKey, type Subject } from "../model/finding.ts";

export const DEFAULT_CLOSURE_CAP = 100_000;

interface Direct {
  rule_id: string;
  category: Category;
  subject: Subject;
  confidence: Confidence;
  target: Target;
  evidence: { path: string[] };
}

interface Candidate<F> {
  origin: F;
  caller: Subject;
  path: string[];
  rank: number;
  dynamic: boolean;
}

interface Reach {
  path: string[];
  dynamic: boolean;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i] ?? "";
    const right = b[i] ?? "";
    if (left !== right) return left < right ? -1 : 1;
  }
  return a.length - b.length;
}

/** Better: stronger, then shorter, then the lexicographically smaller path. */
function betterThan<F>(a: Candidate<F>, b: Candidate<F>): boolean {
  return (
    a.rank - b.rank < 0 ||
    (a.rank === b.rank &&
      (a.path.length - b.path.length < 0 ||
        (a.path.length === b.path.length && comparePaths(a.path, b.path) < 0)))
  );
}

/**
 * Derived findings for every caller that reaches a function with a direct finding of a propagating
 * category, transitively.
 * A call edge matches a function by schema and name. Per rule and caller, the strongest chain is
 * kept: the weakest link sets the confidence, then the shortest path, then the smaller path.
 */
export function propagate<F extends Direct>(
  direct: F[],
  calls: FactBase["calls"],
  make: (origin: F, caller: Subject, path: string[], confidence: Confidence, target: Target) => F,
  cap: number = DEFAULT_CLOSURE_CAP,
): { findings: F[]; capped: boolean } {
  // callee -> caller key -> that caller's calls to it
  type Callers = Map<string, { caller: Subject; entries: { rank: number; dynamic: boolean }[] }>;
  const callersOf = new Map<string, Callers>();
  for (const call of calls) {
    const callers = callersOf.get(call.callee) ?? (new Map() as Callers);
    const key = subjectKey(call.caller);
    const held = callers.get(key) ?? { caller: call.caller, entries: [] };
    held.entries.push({
      rank: confidenceRank(call.confidence),
      dynamic: call.target === "dynamic",
    });
    callers.set(key, held);
    callersOf.set(call.callee, callers);
  }

  const directKeys = new Set(direct.map((f) => `${f.rule_id}\0${subjectKey(f.subject)}`));
  const origins = direct
    .filter(
      (f) =>
        f.subject.kind === "function" &&
        (PROPAGATING_CATEGORIES as readonly Category[]).includes(f.category),
    )
    .sort(
      (a, b) =>
        compareText(a.rule_id, b.rule_id) ||
        compareText(subjectKey(a.subject), subjectKey(b.subject)),
    );

  const kept = new Map<string, Candidate<F>>();
  let capped = false;

  for (const origin of origins) {
    const originKey = subjectKey(origin.subject);
    const originRank = confidenceRank(origin.confidence);
    const assigned = new Set<string>([originKey]);
    for (let level = originRank; level < CONFIDENCES.length && !capped; level++) {
      // Breadth-first over the edges no weaker than this level.
      const depth = new Map<string, number>([[originKey, 0]]);
      const nodes = new Map<string, Subject>([[originKey, origin.subject]]);
      const parents = new Map<string, { parent: string; dynamic: boolean }[]>();
      const order: string[] = [originKey];
      for (let next = 0; next < order.length; next++) {
        const key = order[next] ?? "";
        const node = nodes.get(key);
        const nodeDepth = depth.get(key) ?? 0;
        if (node === undefined || node.kind !== "function") continue;
        for (const [callerKey, { caller, entries }] of callersOf.get(qualifiedName(node)) ?? []) {
          const usable = entries.filter((entry) => entry.rank <= level);
          if (usable.length === 0) continue;
          const known = depth.get(callerKey);
          if (known === undefined) {
            depth.set(callerKey, nodeDepth + 1);
            nodes.set(callerKey, caller);
            order.push(callerKey);
          } else if (known !== nodeDepth + 1) continue;
          parents.set(callerKey, [
            ...(parents.get(callerKey) ?? []),
            { parent: key, dynamic: usable.every((entry) => entry.dynamic) },
          ]);
        }
      }

      const reached = new Map<string, Reach>([
        [
          originKey,
          { path: [subjectDisplay(origin.subject)], dynamic: origin.target === "dynamic" },
        ],
      ]);
      for (const key of order.slice(1)) {
        const caller = nodes.get(key);
        let best: Reach | null = null;
        for (const { parent, dynamic } of parents.get(key) ?? []) {
          const below = reached.get(parent);
          if (below === undefined || caller === undefined) continue;
          const candidate = {
            path: [subjectDisplay(caller), ...below.path],
            dynamic: dynamic || below.dynamic,
          };
          const cmp = best === null ? -1 : comparePaths(candidate.path, best.path);
          if (cmp < 0 || (cmp === 0 && best !== null && best.dynamic && !candidate.dynamic)) {
            best = candidate;
          }
        }
        if (best !== null) reached.set(key, best);
      }

      for (const key of order.slice(1)) {
        const caller = nodes.get(key);
        const route = reached.get(key);
        if (caller === undefined || route === undefined || assigned.has(key)) continue;
        assigned.add(key);
        const identity = `${origin.rule_id}\0${key}`;
        if (directKeys.has(identity)) continue;
        const candidate = { origin, caller, ...route, rank: level };
        const held = kept.get(identity);
        if (held === undefined) {
          if (kept.size >= cap) {
            capped = true;
            break;
          }
          kept.set(identity, candidate);
        } else if (betterThan(candidate, held)) kept.set(identity, candidate);
      }
    }
  }

  const findings = [...kept.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([, c]) =>
      make(
        c.origin,
        c.caller,
        c.path,
        CONFIDENCES[c.rank] ?? "possible",
        c.dynamic ? "dynamic" : c.origin.target,
      ),
    );
  return { findings, capped };
}
