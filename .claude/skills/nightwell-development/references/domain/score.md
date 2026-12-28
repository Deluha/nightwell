# Dependency score

The score says how strongly each feature area is tied to the platform. It is not an estimate of effort,
time or cost, and Nightwell gives none. There is no overall number: areas are not comparable enough to add.

The definition is data: `data/score/score.yaml`, loaded only from the package. Its thresholds, inputs and
denominators have their home there; a change to it is an ask-first item and raises `definition_version`.
`src/score/` computes it; the report carries the result in `score`.

## What is counted

- An item is counted once per confidence column, at its worst finding. Items are database objects and code
  or configuration locations.
- A privilege counts as the object it is granted on, whatever the number of roles and privileges; default
  privileges count as their schema. A database without user objects therefore stays in a low REST band.
- Suppressed findings, until they expire, `portable` findings and findings of experimental rules are not counted.
- `certain`, `probable` and `possible` have separate columns. An item can be in more than one, so columns are
  never summed. `possible` never sets the band.
- Tie kinds are shown beside the counts and never summed with each other (R11).
- `resolutions` splits each confidence's items into `shim` and `per_item`, which sum to them. An item counts
  as `shim` only when every counted tie on it, in any area and at any confidence, names a shim. The split
  changes no band, severity or share.

## Band and share

The band comes from the distinct tied items at the confidences the definition names, and saturates at `high`.
The share is tied objects over a population, and exists only where the definition declares one. The database
population leaves out managed schemas; the REST population is what the exposure rules match. A finding on
part of a table counts as its table. An empty population gives no share. A privilege
alone does not make its object tied in the share. For the REST layer, exposure to the API roles is itself the tie, so its
share is close to everything whenever the rules run.

## Status

- `scanned`: every input the area reads from was scanned in full.
- `incomplete`: some input was missing or partly read; `gaps` names it. The counts are a lower bound.
- `not-scanned`: no input was scanned; ties, band and share are `null`, never zero.

## Properties held by tests

Adding a tie never lowers a count or a band; adding a control changes no band; raising a severity lowers nothing.
