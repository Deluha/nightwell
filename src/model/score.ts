import type { FeatureArea } from "./areas.ts";
import type {
  AreaScoreStatus,
  Band,
  Confidence,
  Input,
  InputStatus,
  TieKind,
  TieSeverity,
} from "./enumerations.ts";
import type { Matcher } from "./rule.ts";

export interface BandThreshold {
  ties: number;
  redesign?: number;
}

export interface ScoreShareDefinition {
  outside_managed_schemas: boolean;
  /** Which subjects of the extracted facts are members of the population. */
  match: Matcher;
}

/** The document of `data/score/score.yaml`. */
export interface ScoreDefinition {
  schema_version: 1;
  definition_version: number;
  band_confidences: Confidence[];
  bands: Record<Exclude<Band, "none">, BandThreshold>;
  areas: Record<FeatureArea, { inputs: Input[]; share: ScoreShareDefinition | null }>;
}

/** The items of one confidence; an item is counted once, at its worst severity. */
export interface ConfidenceTies {
  confidence: Confidence;
  severities: Record<TieSeverity, number>;
  /** Never added together. */
  tie_kinds: Record<TieKind, number>;
  /**
   * The same items by what resolves them: `shim` when every counted tie on the item names one, else
   * `per_item`.
   */
  resolutions?: { shim: number; per_item: number };
}

export interface ScoreShare {
  tied: number;
  total: number;
}

export interface AreaScore {
  area: FeatureArea;
  status: AreaScoreStatus;
  /** The inputs of the area that were not scanned in full. */
  gaps: { input: Input; status: InputStatus }[];
  /** Null, as `ties` and `share` are, when the area was not scanned. */
  band: Band | null;
  ties: ConfidenceTies[] | null;
  share: ScoreShare | null;
}

export interface Score {
  definition_version: number;
  /** In the order of the feature areas. */
  areas: AreaScore[];
}
