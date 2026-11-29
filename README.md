[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Hugo1874/rubiks-cube-solver-02-run-20261129/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Hugo1874/rubiks-cube-solver-02-run-20261129/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

# Rubik's Cube Solver — make.fun `rubiks-cube-solver-01-run-20261129`

A 3×3 Rubik's Cube solver entry. `main.ts` is plain JavaScript (no imports
beyond `node:fs` / `node:path`, no dependencies, no network) and runs as-is
under Node 22's type stripping: `node main.ts`.

## Contract (from the official kit)

- The harness runs `node /bot/main.ts` once for a set of 10 instances, with a
  single 60-second wall clock for the whole set (1 CPU, 512 MB).
- Input: `/input/<id>/cube.txt` for `i001`…`i010` — a 54-letter facelet string
  in Kociemba's order (faces U, R, F, D, L, B; each letter names the center
  color of its home face). `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`
  environment variables override the mounts (the kit starter's convention).
- Output: `/output/<id>/solution.txt` — whitespace-separated move tokens
  (face letter + optional `2` or `'`), half-turn metric, ≤ 1,024 bytes.
- Instances are random 16–18-move scrambles with no cancelling neighbours;
  `par = scramble length − 2`. Per instance, a solve scores
  `200 + 800 · min(1, par / moves)²` (1,000 at or under par); an unanswered
  instance scores 0 and ranks the entry below every fully-answering entry.
- The entry is executed twice and the outputs must match byte-for-byte, so
  all search budgets below are **node counts, never the clock**.
- A reward requires beating the house baseline (make.fun's two-phase solver)
  on the scored set.

## Method

Kociemba-style two-phase search over a cubie model (corners/edges with
orientation), all tables generated at start-up (~3.5 s) by BFS:

- **Phase 1** enumerates sequences into the G1 subgroup
  (⟨U, D, R², F², L², B²⟩) in the (twist, flip, slice) coordinate space,
  pruned by BFS distance tables for twist×slice and flip×slice.
- **Phase 2** finishes inside G1 with an IDA* whose heuristic is the max of
  corner-permutation, UD-edge-permutation and slice-permutation tables plus
  the two *combined* (permutation × slice-permutation) tables — strong enough
  that phase 2 is effectively optimal for each phase-1 exit.
- The search runs on the cube, on its **inverse** (solving the inverse and
  inverting the sequence), and on **six whole-cube rotations** (the phase-1
  subgroup depends on which axis is vertical; rotated copies are
  color-relabelled back to the standard scheme and their solutions mapped
  back move-by-move). Every candidate is verified against the cubie model
  before it can win.
- **Improvement rounds** re-run the two-phase search with a strictly tighter
  total-length cap until no shorter solution turns up.
- A full-cube IDA* (corner permutation, orientation×slice, and four 5-edge
  permutation pattern databases) remains only as a fallback if two-phase ever
  found nothing.

Typical result: **19–21 moves** for the 14–16-par instances.

## Measured results (this machine, Node 24)

- Official practice set, scored with the kit's own scorer: **655,448**
  (house baseline on the same set: 564,967), all 10 answered, 12.4 s total
  including table generation; a second run produced byte-identical outputs.
- `tests/random-test.mjs` — 40 fresh instances from the kit's own generator
  (seed 20261129): **40/40 solved**, verified with the kit's cube code,
  average 19.35 moves, average 687.6 points per instance, ~0.93 s per cube
  including amortized start-up.

## Files

- `main.ts` — the entry (solver + harness adapter).
- `tests/random-test.mjs` — seeded end-to-end test; needs the official kit:
  `KIT_DIR=<unpacked kit> node tests/random-test.mjs [count] [seed]`.
- `LICENSE` — MIT.

## License

MIT — see `LICENSE`.
