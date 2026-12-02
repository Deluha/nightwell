import type { Confidence, FactSource, MatcherKind, Target } from "./enumerations.ts";
import type { Subject } from "./finding.ts";

/** The matcher kinds that test a fact; the other two test the subject itself. */
export type FactKind = Exclude<MatcherKind, "subject-kind" | "exposed-schema">;

export interface Fact {
  kind: FactKind;
  value: string;
  source: FactSource;
  confidence: Confidence;
  target: Target;
  /** The qualified routine name through which a privilege or exposure fact applies; otherwise null. */
  via: string | null;
}

export interface SubjectFacts {
  subject: Subject;
  facts: Fact[];
  exposed: boolean;
}

export interface FactBase {
  subjects: SubjectFacts[];
  /** Facts about the database as a whole, for `applies_when`. */
  database: Fact[];
  calls: { caller: Subject; callee: string; confidence: Confidence; target: Target }[];
}
